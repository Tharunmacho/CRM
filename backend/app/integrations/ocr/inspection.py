"""Local, bounded inspection before any document is sent to an OCR provider."""
from __future__ import annotations

import contextlib
import csv
import dataclasses
import hashlib
import io
import contextvars
import logging
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import unicodedata
import zipfile
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from pathlib import Path

import pymupdf as fitz
from PIL import Image, ImageOps, ImageStat

from app.core.cpus import available_cpus, default_page_workers

from . import page_enhance as enhance
from . import script_pass
from . import second_opinion
from . import read_merge as merge
from . import validators
from .classification import classify_page, classify_pages, identity_hint, kind_known, needs_more_reading
from .classification import _evidence as classification_evidence


class InspectionError(ValueError):
    """Actionable input/inspection failure, safe to show without document data.

    ``retryable`` marks a failure of this server rather than of the document (a missing
    converter, a timeout): trying again later can succeed, so it is never a reason to
    set the document aside.
    """

    def __init__(self, message: str = "", *, retryable: bool = False):
        super().__init__(message)
        self.retryable = retryable


@dataclass
class InspectedPage:
    page_number: int
    status: str
    document_type: str
    method: str
    text: str = field(repr=False)
    confidence: float = 0.0
    reason: str = ""
    # Further kinds a page also belongs to (a passport and Aadhaar copy on one sheet).
    also: list[str] = field(default_factory=list)
    # True when the kind was taken from the adjoining document, not from the page itself.
    inherited: bool = False


_IMAGE_FORMATS = {"jpeg", "jpg", "png", "gif", "bmp", "tiff", "webp", "mpo", "heif", "heic"}


@dataclass
class Inspection:
    pages: list[InspectedPage]
    page_count: int
    source_format: str
    warnings: list[str]
    _pdf: bytes = field(repr=False)
    # Set by a caller that extracts only the confidently classified pages of a file
    # that also has unread/unclassified ones. Those pages are never selected.
    allow_partial: bool = field(default=False, repr=False)
    # What the local read covered: every page is counted as read, blank or unread.
    completeness: dict = field(default_factory=dict, repr=False)
    # Identity patterns found by the local read (values stay in memory; see ``validators.LocalPatterns``).
    patterns: "validators.LocalPatterns | None" = field(default=None, repr=False)
    # Set on the partial inspection handed out after the first look: the page reader's lock, so that cutting pages out of
    # the PDF never runs at the same moment as the reader rendering a page (PyMuPDF is not thread safe).
    _lock: object = field(default=None, repr=False)

    def _pages_of(self, kind: str) -> list[int]:
        return [p.page_number for p in self.pages
                if p.status == "read" and (p.document_type == kind or kind in p.also)]

    @property
    def resume_pages(self) -> list[int]:
        return self._pages_of("resume")

    @property
    def passport_pages(self) -> list[int]:
        return self._pages_of("passport")

    @property
    def aadhaar_pages(self) -> list[int]:
        return self._pages_of("aadhaar")

    @property
    def inherited_pages(self) -> list[int]:
        return [p.page_number for p in self.pages if p.status == "read" and p.inherited]

    @property
    def decorative_image(self) -> bool:
        """A single picture with no document text at all: a logo, signature or photo."""
        if self.source_format not in _IMAGE_FORMATS or len(self.pages) != 1:
            return False
        page = self.pages[0]
        if page.status == "blank":
            return True
        return page.status == "unread" and sum(c.isalnum() for c in page.text) < 15

    @property
    def unread_pages(self) -> list[int]:
        return [p.page_number for p in self.pages if p.status == "unread"]

    @property
    def unknown_pages(self) -> list[int]:
        return [p.page_number for p in self.pages if p.status == "read" and p.document_type == "unknown"]

    @property
    def complete(self) -> bool:
        return len(self.pages) == self.page_count and not self.unread_pages and not self.unknown_pages

    @property
    def has_classified_pages(self) -> bool:
        return bool(self.resume_pages or self.passport_pages or self.aadhaar_pages)

    def to_dict(self, *, include_text: bool = False) -> dict:
        pages = [asdict(page) for page in self.pages]
        if not include_text:
            for page in pages:
                page.pop("text")
        return {
            "source_format": self.source_format, "page_count": self.page_count,
            "pages": pages, "resume_pages": self.resume_pages,
            "passport_pages": self.passport_pages, "aadhaar_pages": self.aadhaar_pages,
            "unread_pages": self.unread_pages, "inherited_pages": self.inherited_pages,
            "unknown_pages": self.unknown_pages, "warnings": list(self.warnings),
            "complete": self.complete, "completeness": dict(self.completeness),
        }

    def pdf_for_pages(self, page_numbers: list[int], *, allow_unresolved: bool = False) -> bytes:
        """Only verified pages; positions in the report always name the original.

        ``allow_unresolved`` also lets through pages that could not be read or identified: the caller sends them to the
        document reader as candidates (the reader decides whether they are a passport or an Aadhaar card)."""
        if not (self.complete or self.allow_partial or allow_unresolved):
            raise InspectionError("Some pages could not be read or identified. Check the page results before sending this document.")
        if not page_numbers:
            raise InspectionError("No matching pages were identified in this document.")
        if any(type(n) is not int or n < 1 or n > self.page_count for n in page_numbers):
            raise InspectionError("You chose page numbers that this document does not have.")
        wanted = sorted(set(page_numbers))
        if not allow_unresolved and any(self.pages[n - 1].status != "read" or self.pages[n - 1].document_type == "unknown" for n in wanted):
            raise InspectionError("Only pages that were read and identified can be selected.")
        with (self._lock or contextlib.nullcontext()):
            with fitz.open(stream=self._pdf, filetype="pdf") as source, fitz.open() as subset:
                for number in wanted:
                    subset.insert_pdf(source, from_page=number - 1, to_page=number - 1)
                return subset.tobytes(garbage=4, deflate=True, no_new_id=True)

    def resume_pdf(self) -> bytes:
        return self.pdf_for_pages(self.resume_pages)


@dataclass
class OCRRead:
    text: str
    confidence: float
    reason: str = ""
    # A failure of this attempt (time limit, crashed process) that one more attempt can fix.
    retryable: bool = False
    words: int = 0
    # Words recognised with real confidence: the measure used to choose between attempts.
    good_words: int = 0
    # Median height in pixels of a recognised word; small values mean small print.
    text_height: float = 0.0
    # Lines and words with boxes (0..1 of the image), kept for merging reads of one page.
    lines: list = field(default_factory=list, repr=False)
    items: list = field(default_factory=list, repr=False)
    # How the text was obtained: the best setting, every setting tried, and measures (never text).
    setting: str = ""
    variants: list = field(default_factory=list)
    raw_confidence: float = 0.0
    notes: dict = field(default_factory=dict)
    # True when the page is a picture with almost no text (a photo page, a card photo).
    photo: bool = False


# Pixels per inch of the first pass. 200 reads normal print as well as 300 and is faster.
OCR_BASE_DPI = 200
# Second look at small print or a first pass with low confidence.
OCR_HIGH_DPI = 300
# The reading pipeline has one log, "crm.reading" (see services/document_extraction.py); READING_FILE is the short id of
# the file being read, set by the caller, so a line says which file it is about.
log = logging.getLogger("crm.reading")
READING_FILE: contextvars.ContextVar[str] = contextvars.ContextVar("reading_file", default="")
_ACCEPT_CONFIDENCE = 72.0
_SMALL_TEXT_PX = 20
_MAX_RENDER_PIXELS = 40_000_000
_MIN_RENDER_DPI = 40  # below this a page is not legible whatever its box says; an absurd page box is refused instead
_MAX_IMAGE_FRAMES = 500
_DEFAULT_PAGE_WORKERS = default_page_workers()
_LANGUAGE = re.compile(r"[A-Za-z0-9_]+(?:\+[A-Za-z0-9_]+)*")

try:  # HEIC/HEIF photos are read when the optional decoder is installed.
    import pillow_heif  # type: ignore

    pillow_heif.register_heif_opener()
except Exception:  # pragma: no cover - optional dependency
    pass


class _BitmapGauge:
    """Counts page bitmaps alive at once, so memory stays provably bounded."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.alive = 0
        self.peak = 0

    def reset(self) -> None:
        with self._lock:
            self.alive = self.peak = 0

    def hold(self) -> "_BitmapGauge._Hold":
        return _BitmapGauge._Hold(self)

    class _Hold:
        def __init__(self, gauge: "_BitmapGauge") -> None:
            self._gauge = gauge

        def __enter__(self) -> None:
            with self._gauge._lock:
                self._gauge.alive += 1
                self._gauge.peak = max(self._gauge.peak, self._gauge.alive)

        def __exit__(self, *exc) -> None:
            with self._gauge._lock:
                self._gauge.alive -= 1


_GAUGE = _BitmapGauge()


def find_tesseract(command: str | None = None) -> str | None:
    if command:
        return shutil.which(command) or (str(Path(command)) if Path(command).is_file() else None)
    found = shutil.which("tesseract")
    if found:
        return found
    if os.name == "nt":
        fallback = Path(r"C:\Program Files\Tesseract-OCR\tesseract.exe")
        if fallback.is_file():
            return str(fallback)
    return None


def _find_libreoffice() -> str | None:
    found = shutil.which("soffice") or shutil.which("libreoffice")
    if found:
        return found
    if os.name == "nt":
        fallback = Path(r"C:\Program Files\LibreOffice\program\soffice.exe")
        if fallback.is_file():
            return str(fallback)
    return None


_LANGUAGE_CACHE: dict[tuple[str, str], str] = {}
# Set while the optional script packs are looked up: a missing one is reported by ``_installed_script_packs``, once, not as the
# "Tamil text will be read poorly" warning of the base languages.
_QUIET_MISSING: contextvars.ContextVar[bool] = contextvars.ContextVar("ocr_quiet_missing", default=False)
# Where the languages of a (command, languages) pair were found: a folder passed as --tessdata-dir, or None for the
# Tesseract install's own folder. Filled by _usable_languages; _tesseract only looks it up (it never probes).
_TESSDATA_CHOICE: dict[tuple[str, str], str | None] = {}

_INSTALL_HINT = "run backend/scripts/install_ocr_languages.py, which needs no admin rights, or install the language pack"


def _configured_tessdata_dir() -> Path | None:
    """The folder of language files this installation keeps for itself (``OCR_TESSDATA_DIR``), when it exists."""
    value = os.environ.get("OCR_TESSDATA_DIR")
    if value is None:
        try:
            from app.core.config import get_settings

            value = get_settings().ocr_tessdata_dir
        except Exception:
            value = ""
    value = (value or "").strip()
    if not value:
        return None
    folder = Path(value)
    return folder if folder.is_dir() else None


def _list_languages(command: str, tessdata: Path | None) -> set[str] | None:
    """The language packs Tesseract finds (in ``tessdata`` when given), or None when it cannot say."""
    args = [command, "--list-langs"] + (["--tessdata-dir", str(tessdata)] if tessdata else [])
    try:
        result = subprocess.run(args, capture_output=True, timeout=15, check=False,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    return {line.strip() for line in result.stdout.decode("utf-8", "replace").splitlines()[1:] if line.strip()}


def _warn_missing(missing: list[str]) -> None:
    if "tam" in missing:
        log.warning("Tamil text will be read poorly: install tam.traineddata (%s).", _INSTALL_HINT)
    others = [lang for lang in missing if lang != "tam"]
    if others:
        log.warning("OCR language pack(s) %s not installed, so text in those scripts will be read poorly (%s).",
                    ", ".join(others), _INSTALL_HINT)


def _usable_languages(command: str, languages: str) -> str:
    """The requested language packs that are installed (``eng`` when none are).

    A missing pack makes Tesseract fail every page, so it is dropped up front rather than
    discovered page by page. The packs may come from the Tesseract install or from this installation's own folder
    (``OCR_TESSDATA_DIR``; Tesseract reads one folder per call, so that folder also holds ``eng`` and ``osd``); the
    source holding more of the wanted packs wins, the install on a tie. A missing pack is reported once.
    """
    key = (command, languages)
    if key in _LANGUAGE_CACHE:
        return _LANGUAGE_CACHE[key]
    wanted = languages if _LANGUAGE.fullmatch(languages or "") else "eng"
    wanted_list = list(dict.fromkeys(wanted.split("+")))
    chosen = wanted
    folder: str | None = None
    system = _list_languages(command, None)
    if system is not None:
        kept = [lang for lang in wanted_list if lang in system]
        own_dir = _configured_tessdata_dir()
        own = _list_languages(command, own_dir) if own_dir else None
        # A folder is only usable when it holds the base and the orientation data too, and the ``tsv`` output setting
        # (without it Tesseract silently prints plain text instead of the word table): it replaces the install's folder.
        if own_dir is not None and not (own is not None and {"eng", "osd"} <= own and (own_dir / "configs" / "tsv").is_file()):
            log.warning("OCR language folder %s is ignored: it must hold eng.traineddata, osd.traineddata and configs/tsv (%s).",
                        own_dir, _INSTALL_HINT)
            own = None
        if own is not None:
            own_kept = [lang for lang in wanted_list if lang in own]
            if len(own_kept) > len(kept):
                kept, folder = own_kept, str(own_dir)
        available = (own if folder else system)
        chosen = "+".join(kept) if kept else ("eng" if "eng" in available else wanted)
        missing = [lang for lang in wanted_list if lang not in kept]
        if missing and not _QUIET_MISSING.get():
            _warn_missing(missing)
    _LANGUAGE_CACHE[key] = chosen
    _TESSDATA_CHOICE[(command, chosen)] = folder
    return chosen


def _default_aadhaar_languages() -> str:
    """The packs an Aadhaar page is read with a second time (``OCR_AADHAAR_LANGUAGES``; Tamil with English by default)."""
    value = os.environ.get("OCR_AADHAAR_LANGUAGES")
    if value is None:
        try:
            from app.core.config import get_settings

            value = get_settings().ocr_aadhaar_languages
        except Exception:
            value = "eng+tam"
    return (value or "").strip()


_SCRIPT_WARNED: set[tuple[str, str]] = set()


def _script_languages_setting() -> str:
    """The packs a badly read page may be re-read with (``OCR_SCRIPT_LANGUAGES``; blank: the pass is off)."""
    value = os.environ.get("OCR_SCRIPT_LANGUAGES")
    if value is None:
        try:
            from app.core.config import get_settings

            value = get_settings().ocr_script_languages
        except Exception:
            value = script_pass.DEFAULT_PACKS
    return (value or "").strip()


def _installed_script_packs(command: str, configured: str) -> tuple[tuple[str, ...], str]:
    """(the configured script packs that are installed, the language string that reads all of them and English at once).

    ``_usable_languages`` drops what is missing (one warning) and remembers which folder holds the rest, so the probe string
    and the later ``<pack>+eng`` reads both find their files."""
    wanted = script_pass.enabled_packs(configured)
    if not wanted:
        return (), ""
    token = _QUIET_MISSING.set(True)
    try:
        probe = _usable_languages(command, "+".join(["eng", *wanted]))
    finally:
        _QUIET_MISSING.reset(token)
    have = set(probe.split("+"))
    installed = tuple(pack for pack in wanted if pack in have)
    if len(installed) < len(wanted) and (command, configured) not in _SCRIPT_WARNED:
        _SCRIPT_WARNED.add((command, configured))
        log.info("OCR script pack(s) %s not installed: pages in those scripts keep their English read (%s).",
                 ", ".join(pack for pack in wanted if pack not in have), _INSTALL_HINT)
    return (installed, probe) if installed else ((), "")


def _usable_native(text: str) -> bool:
    """Whether a page's embedded text is a real, complete text layer and not stray characters.

    Besides damaged glyph mappings and letter-spaced text, a layer must carry enough words, be
    mostly letters and digits, and not be made of single-character fragments.
    """
    visible = [c for c in text if not c.isspace()]
    if len(visible) < 80:
        return False
    damaged = sum(c == "\ufffd" or unicodedata.category(c) in {"Cc", "Cs", "Co", "Cn"} for c in visible)
    if damaged / len(visible) >= 0.02 or re.search(r"\b[A-Za-z]\s[A-Za-z]\s[A-Za-z]\s[A-Za-z]\b", text):
        return False
    words = [token for token in text.split() if any(c.isalnum() for c in token)]
    if len(words) < 12:
        return False
    if sum(c.isalnum() for c in visible) / len(visible) < 0.5:
        return False
    fragments = sum(sum(c.isalnum() for c in token) == 1 for token in words)
    return fragments / len(words) <= 0.35


def _blank(image: Image.Image) -> bool:
    # Empty OCR is never evidence of a blank page. Require a render that is white apart
    # from a few scanner specks.
    grey = image if image.mode == "L" else image.convert("L")
    if grey.getextrema()[0] >= 245:
        return True
    histogram = grey.histogram()
    # Ink is whatever is clearly darker than the paper: a faint fax or a pale photocopy has no pixel below 160
    # yet is far from blank, so the cut follows the paper tone.
    total, running, paper = sum(histogram), 0, 255
    for level, count in enumerate(histogram):
        running += count
        if running >= total / 2:
            paper = level
            break
    return sum(histogram[:max(160, min(200, paper - 30))]) <= 20


def _parse_tsv(raw: str, size: tuple[int, int] | None = None) -> OCRRead:
    lines: dict[tuple[str, ...], list[tuple]] = {}
    scores: list[float] = []
    heights: list[int] = []
    seen_header = False
    for row in raw.split("\n"):
        row = row.rstrip("\r")
        if not row:
            continue
        columns = row.split("\t", 11)
        if columns[0] == "level":
            seen_header = True
            continue
        if len(columns) < 12:
            continue
        try:
            level, confidence = int(columns[0]), float(columns[10])
        except ValueError:
            continue
        word = columns[11].strip()
        if level != 5 or not word or confidence < 0:
            continue
        try:
            left, top, width, height = (int(columns[i]) for i in (6, 7, 8, 9))
        except ValueError:
            left = top = width = height = 0
        lines.setdefault(tuple(columns[1:5]), []).append((left, top, left + width, top + height, word, confidence))
        scores.append(confidence)
        if sum(c.isalnum() for c in word) >= 2:
            heights.append(height)
    if raw.strip() and not seen_header and not scores:
        return OCRRead("", 0, "Tesseract returned an unreadable response.")
    heights.sort()
    scale_x, scale_y = (1.0 / size[0], 1.0 / size[1]) if size and size[0] and size[1] else (1.0, 1.0)
    items = [(w[0] * scale_x, w[1] * scale_y, w[2] * scale_x, w[3] * scale_y, w[4], w[5]) for ws in lines.values() for w in ws]
    built = [merge.Line(" ".join(w[4] for w in ws), sum(w[5] for w in ws) / len(ws), len(ws),
                        (min(w[0] for w in ws) * scale_x, min(w[1] for w in ws) * scale_y,
                         max(w[2] for w in ws) * scale_x, max(w[3] for w in ws) * scale_y))
             for ws in lines.values()]
    return OCRRead(
        "\n".join(" ".join(w[4] for w in words) for words in lines.values()),
        sum(scores) / len(scores) if scores else 0,
        words=len(scores), good_words=sum(score >= 60 for score in scores),
        text_height=float(heights[len(heights) // 2]) if heights else 0.0,
        lines=built, items=items,
    )


class _ProcessBudget:
    """At most ``limit`` Tesseract processes at once in this process, however many threads ask.

    The extraction queue runs several documents, each with several page workers; without one
    shared budget their product would swamp the machine. A caller that cannot get a slot in time
    gets a retryable time-limit read, exactly like a slow page.
    """

    def __init__(self, limit: int) -> None:
        self.limit = max(1, limit)
        self._slots = threading.BoundedSemaphore(self.limit)
        self._lock = threading.Lock()
        self.running = 0
        self.peak = 0

    def acquire(self, timeout: float) -> bool:
        if not self._slots.acquire(timeout=max(0.0, timeout)):
            return False
        with self._lock:
            self.running += 1
            self.peak = max(self.peak, self.running)
        return True

    def release(self) -> None:
        with self._lock:
            self.running -= 1
        self._slots.release()


def _default_process_limit() -> int:
    try:
        configured = int(os.environ.get("OCR_MAX_TESSERACT_PROCESSES", "0"))
    except ValueError:
        configured = 0
    # One Tesseract process per usable CPU: more only makes pages contend and miss their time limit together.
    return configured if configured > 0 else max(2, available_cpus())


_PROCESSES = _ProcessBudget(_default_process_limit())


def set_process_limit(limit: int) -> _ProcessBudget:
    """Replace the shared Tesseract process budget (used by tests and by deployments with other needs)."""
    global _PROCESSES
    _PROCESSES = _ProcessBudget(limit)
    return _PROCESSES


def _tesseract(image: Image.Image, command: str, languages: str, timeout: float, *,
               psm: int = 3, dpi: int = OCR_BASE_DPI, config: tuple[str, ...] = ()) -> OCRRead:
    started = time.monotonic()
    budget = _PROCESSES
    if not budget.acquire(timeout):
        return OCRRead("", 0, "Local OCR reached the page time limit.", retryable=True)
    try:
        timeout = max(0.01, timeout - (time.monotonic() - started))
        with tempfile.TemporaryDirectory(prefix="crm-page-ocr-") as directory:
            image_path = Path(directory) / "page.png"
            image.save(image_path, format="PNG", compress_level=1)
            env = {**os.environ, "OMP_THREAD_LIMIT": os.environ.get("OMP_THREAD_LIMIT", "1")}
            # LSTM engine only; keep the space between words. Some trained-data sets are
            # legacy-only, so a rejected --oem is retried once without it.
            for use_oem in (True, False):
                args = [command, str(image_path), "stdout", "-l", languages, "--dpi", str(int(dpi)), "--psm", str(psm)]
                tessdata = _TESSDATA_CHOICE.get((command, languages))
                if tessdata:
                    args += ["--tessdata-dir", tessdata]
                if use_oem:
                    args += ["--oem", "1"]
                args += ["-c", "preserve_interword_spaces=1"]
                for option in config:
                    args += ["-c", option]
                args += ["tsv"]
                try:
                    result = subprocess.run(
                        args, capture_output=True, timeout=max(0.01, timeout), check=False, env=env,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                except subprocess.TimeoutExpired:
                    return OCRRead("", 0, "Local OCR reached the page time limit.", retryable=True)
                except OSError:
                    return OCRRead("", 0, "Tesseract could not start. Install it or configure TESSERACT_CMD.")
                if result.returncode and use_oem and b"oem" in result.stderr.lower():
                    continue
                break
    finally:
        budget.release()
    if result.returncode:
        return OCRRead("", 0, "We could not read this page. Ask your system administrator to check the document reader's language settings.",
                       retryable=True)
    return _parse_tsv(result.stdout.decode("utf-8", errors="replace"), image.size)


def _skew_angle(image: Image.Image) -> float:
    """Degrees to turn a scan so its lines run level (0 when it is straight or has no lines).

    Looks for the turn that makes the rows of ink most uneven (text lines against white gaps),
    on a small copy, so it costs a few milliseconds per page.
    """
    if min(image.size) < 300:
        return 0.0
    small = image if image.mode == "L" else image.convert("L")
    small = small.copy()
    small.thumbnail((600, 600))
    ink = ImageOps.invert(small).point(lambda v: 255 if v > 100 else 0)

    def sharpness(angle: float) -> float:
        turned = ink.rotate(angle, resample=Image.BILINEAR, fillcolor=0) if angle else ink
        return ImageStat.Stat(turned.resize((1, turned.height), Image.BOX)).var[0]

    base = sharpness(0)
    if base <= 0 and sharpness(2) <= 0:
        return 0.0
    best, best_score = 0.0, base
    for step, span in ((2.0, 10.0), (0.5, 1.5)):
        centre, angle = best, best - span
        while angle <= centre + span + 1e-9:
            if abs(angle) <= 12.0:
                score = sharpness(angle)
                if score > best_score:
                    best, best_score = angle, score
            angle += step
    return best if abs(best) >= 1.0 and best_score > base * 1.08 else 0.0


def _better(candidate: OCRRead, current: OCRRead) -> bool:
    if not candidate.text.strip():
        return False
    if not current.text.strip():
        return True
    return (candidate.good_words, candidate.confidence) > (current.good_words, current.confidence)


def _accepted(read: OCRRead) -> bool:
    return read.confidence >= _ACCEPT_CONFIDENCE and read.words >= 1


# Seconds a hard page may spend on extra reading settings (not counting the first pass), and on the
# targeted passport/Aadhaar passes. Clean pages never reach either.
LADDER_SECONDS = 4.5
SPECIAL_SECONDS = 2.5
# Share of a page's ink that must lie under recognised words for the first pass to be trusted.
_MIN_COVERAGE = 0.5
# Extra reading settings, in order: (name, image preparation, Tesseract page-segmentation mode).
_LADDER = (
    ("sparse", "grey", 11),
    ("flat", "flat", 6),
    ("contrast", "clahe", 3),
    ("binary", "adapt", 6),
    ("sharp", "sharp", 3),
    ("red", "redflat", 3),
)
_MRZ_CONFIG = ("tessedit_char_whitelist=ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<", "load_system_dawg=0", "load_freq_dawg=0")
_DIGIT_CONFIG = ("tessedit_char_whitelist=0123456789", "load_system_dawg=0", "load_freq_dawg=0")
_PASSPORT_HINT = re.compile(r"passport|republic of|\bp<[a-z]{3}|nationality|place of (?:birth|issue)|surname|given name", re.I)
# What says a page carries a machine-readable zone worth a targeted look (the captions "nationality" or "surname" also sit on ID cards
# and permits, which have none).
_MRZ_CUE = re.compile(r"passport|\bp\s*<\s*[a-z]{3}", re.I)
_AADHAAR_HINT = re.compile(r"aadhaar|aadhar|uidai|unique identification|government of india|\bvid\b|enrol|year of birth|\bdob\b|\bmale\b|\bfemale\b", re.I)


def _second_deadline(window_end: float) -> float:
    """When to stop waiting for the second engine: most of the page window, but never less than its own
    run allowance, so a busy machine slows a hard page down instead of costing it the better read."""
    now = time.monotonic()
    if window_end - now < second_opinion.MIN_SECONDS_LEFT:
        return now  # the page window is (nearly) used up: no second engine, the time limit stands
    return now + max((window_end - now) * 0.6, second_opinion.RUN_SECONDS)


def _prepare(kind: str, hi: Image.Image, color=None) -> Image.Image | None:
    if kind == "grey":
        return hi
    cv = enhance.has_cv()
    if kind == "flat":
        return enhance.cv_flatten(hi) if cv else enhance.flatten_background(hi)
    if kind == "clahe":
        return enhance.cv_clahe(hi) if cv else enhance.local_contrast(hi)
    if kind == "adapt":
        return enhance.cv_adaptive(hi) if cv else enhance.local_threshold(hi)
    if kind == "sharp":
        return enhance.sharpen(enhance.cv_denoise(hi) if cv else enhance.denoise(hi))
    return None  # "redflat" is prepared by the caller (it needs the colour render, see ``red_flat``)


_TURNS = {90: getattr(Image, "Transpose", Image).ROTATE_90, 180: getattr(Image, "Transpose", Image).ROTATE_180,
          270: getattr(Image, "Transpose", Image).ROTATE_270}


def _turn(image: Image.Image, angle: int) -> Image.Image:
    """``image`` turned counter-clockwise by ``angle`` degrees (90, 180, 270): the same sense as ``Image.rotate`` and as the
    rotations ``payload.rotations_from`` hands to the sending step."""
    return image.transpose(_TURNS[angle])


def _upright(image: Image.Image, angle: int, release=None) -> Image.Image:
    """A render of the page turned like the page the reads were made on; the render itself is closed (and released)."""
    try:
        return _turn(image, angle)
    finally:
        image.close()
        if release is not None:
            release(image)


def _text_direction(read: OCRRead, size: tuple[int, int]) -> tuple[int, int, float]:
    """(words wider than tall, words taller than wide, share of words read with low confidence) of a read.

    Free evidence of the page's orientation: Tesseract reports the boxes of sideways text in page coordinates, so words of
    text that runs up or down the sheet are tall, and upside-down or gibberish reads carry mostly low-confidence words."""
    wide = tall = low = counted = 0
    for left, top, right, bottom, word, confidence in read.items:
        if sum(c.isalnum() for c in word) < 3:
            continue
        counted += 1
        low += confidence < 40
        width, height = (right - left) * size[0], (bottom - top) * size[1]
        if width >= 1.3 * height:
            wide += 1
        elif height >= 1.3 * width:
            tall += 1
    return wide, tall, (low / counted if counted else 0.0)


def _bordered_interior(image: Image.Image) -> tuple[int, int, int, int] | None:
    """Find the text area inside a large inset printed frame."""
    if enhance.has_cv():
        import cv2
        import numpy as np

        mask = (np.asarray(image.convert("L")) < 190).astype("uint8")
        contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        width, height = image.size
        for contour in sorted(contours, key=cv2.contourArea, reverse=True)[:1]:
            x, y, w, h = cv2.boundingRect(contour)
            if not (0.28 * width * height < cv2.contourArea(contour) and w < 0.96 * width and h < 0.96 * height):
                break
            dx, dy = round(w * 0.09), round(h * 0.09)
            return (x + dx, y + dy, x + w - dx, y + h - dy)
    from PIL import ImageDraw
    # Work on a small ink mask. Fill the exterior first so a closed printed
    # frame becomes a solid component, just as with an external contour.
    mask = image.convert("L").point(lambda v: 255 if v < 190 else 0)
    mask.thumbnail((400, 400), Image.Resampling.BOX)
    mask = mask.point(lambda v: 255 if v >= 24 else 0)
    w, h = mask.size
    padded = ImageOps.expand(mask, border=1, fill=0)
    ImageDraw.floodfill(padded, (0, 0), 128)
    components = padded.crop((1, 1, w + 1, h + 1)).point(lambda v: 0 if v == 128 else 255)
    # Any component spanning 28% of the sheet intersects this sampling grid.
    for y in range(h // 16, h, max(1, h // 8)):
        for x in range(w // 16, w, max(1, w // 8)):
            if components.getpixel((x, y)) != 255:
                continue
            ImageDraw.floodfill(components, (x, y), 128)
            region = components.point(lambda v: 255 if v == 128 else 0)
            components = components.point(lambda v: 0 if v == 128 else v)
            if region.histogram()[255] <= 0.28 * w * h:
                continue
            left, top, right, bottom = region.getbbox()
            dx, dy = right - left, bottom - top
            if dx < 0.96 * w and dy < 0.96 * h:
                return (round((left + 0.09 * dx) * image.width / w), round((top + 0.09 * dy) * image.height / h),
                        round((right - 0.09 * dx) * image.width / w), round((bottom - 0.09 * dy) * image.height / h))
    return None


def _orientation_plan(read: OCRRead, size: tuple[int, int]) -> tuple[tuple[int, ...], bool]:
    """(turns worth reading the page at, whether the first read already shows the page upright).

    * Text running up or down the page (most words taller than wide): the page is sideways: try 90 and 270.
    * Horizontal text read badly (low confidence or few confident words, the mark of upside-down print): try 180.
    * Horizontal words read with confidence (upside-down print never averages above the mid thirties): upright; no turned
      read can add anything, so the ladder's turned reads are skipped.
    A page with too few words, or a mix of both directions (cards photographed facing different ways), is left to the
    general ladder."""
    if read.words < 6:
        return (), False
    wide, tall, low = _text_direction(read, size)
    if wide + tall < 6:
        return (), False
    if tall >= 5 and tall >= 2 * wide:
        return (90, 270), False
    if wide >= 3 * tall and ((read.words >= 20 and read.confidence >= 45 and low < 0.45)
                             or (wide >= 8 and read.confidence >= 70)):
        return (), True
    if wide >= 2 * tall and (read.confidence < 50 or read.good_words < 0.35 * read.words):
        return (180,), False
    return (), False


def _legible(read: OCRRead) -> bool:
    """A read of real, confidently recognised text that carries no cue of an identity document."""
    return (read.confidence >= 50 and read.good_words >= 10 and len(read.text.strip()) >= 100
            and not identity_hint(read.text))


def _mrz_pending(text: str) -> bool:
    """A page that shows the filler of a machine-readable zone ("<" runs, a "P<xxx" start) yet from which no zone could be
    parsed at all: the targeted zone pass still has work to do. A page that merely says "passport" (a resume line, a visa) or
    whose zone parsed but fails its check digits is not pending."""
    if not text or text.count("<") < 3:
        return False
    return validators.find_mrz(text) is None


def _ocr_image(image: Image.Image, **kwargs) -> OCRRead:
    """Read one page image (see ``_ocr_page``); a page found to lie sideways or upside down is read, and its renders are
    made, turned upright, and the turn is reported in ``notes["rotation"]``."""
    owned: list[Image.Image] = []
    try:
        return _ocr_page(image, owned=owned, **kwargs)
    finally:
        for extra in owned:
            extra.close()


def _ocr_page(image: Image.Image, *, command: str | None, languages: str, deadline: float,
              render=None, dpi: int = OCR_BASE_DPI, render_color=None, hard_deadline: float | None = None,
              need_more=None, fast: bool = False, release=None, owned: list | None = None,
              memo: dict | None = None, script_packs: tuple[str, ...] = (), script_probe: str = "") -> OCRRead:
    """Read one page image, escalating only as far as the page needs.

    ``memo`` (optional) is the page's own notebook across calls: the quick look stores its first read and what it found out
    about the page's orientation, and the full read that follows starts from them instead of reading the page again.

    One fast pass is enough for a clean, well covered page. Otherwise the page is read again under
    other settings (orientation-aware layout, 300 dpi sparse text, sharpened, background-flattened,
    contrast-stretched, binarised, red channel, a cut-out photographed card), each attempt adding
    what the others missed; the reads are merged and noise dropped. Targeted passes then read a
    passport's machine-readable zone and an Aadhaar number. ``render(dpi)`` and
    ``render_color(dpi)`` return a fresh image of the same page at another resolution; ``release(image)`` (optional) is
    told when such a render is closed, so the caller can stop counting it. At most two page bitmaps are alive at once
    (the page as first rendered, and one other render at a time).

    ``need_more(text)`` (optional) says whether the text read so far could still change what the page is taken to be;
    once it answers False the general ladder (second engine, card cut-out, extra settings, deskew, rotation) stops. The
    targeted passport/Aadhaar passes keep their own conditions. Without it, only the read quality decides.
    """
    if not command:
        return OCRRead("", 0, "Tesseract is unavailable. Install it or configure TESSERACT_CMD, then retry.")
    best = OCRRead("", 0, "No readable text was found; the page is not confirmed blank.")
    best_name = ""
    problem: OCRRead | None = None
    timed_out = False
    opened: list[Image.Image] = []

    def free(extra: Image.Image) -> None:
        extra.close()
        if release is not None:
            release(extra)

    tried: list[str] = []
    candidates: list[merge.Candidate] = []

    def attempt(name: str, source: Image.Image, psm: int, resolution: int, *, frame: str = "page",
                config: tuple[str, ...] = (), sparse: bool = False) -> OCRRead | None:
        nonlocal timed_out
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            timed_out = True
            return None
        options = {"config": config} if config else {}
        read = _tesseract(source, command, languages, remaining, psm=psm, dpi=resolution, **options)
        return record(name, read, frame, sparse)

    def record(name: str, read: OCRRead, frame: str = "page", sparse: bool = False) -> OCRRead:
        nonlocal best, best_name, problem, timed_out
        tried.append(name)
        if not read.text.strip() and read.reason:
            problem = problem or read
            timed_out = timed_out or read.retryable and "time limit" in read.reason
        identified = need_more is not None and classify_page(read.text).document_type != "unknown"
        best_identified = need_more is not None and classify_page(best.text).document_type != "unknown"
        if (identified and not best_identified) or (identified == best_identified and _better(read, best)):
            best, best_name = read, name
        lines = merge.regroup_words(read.items, frame) if sparse and read.items else \
            [dataclasses.replace(l, frame=frame) for l in read.lines]
        if lines:
            candidates.append(merge.Candidate(name, lines, merge.read_score(read.confidence, read.words, read.text)))
        return read

    started = time.monotonic()
    turn = 0
    oriented = False
    remembered = memo is not None and memo.get("dpi") == dpi and memo.get("first") is not None and owned is not None
    if remembered:
        first = record(f"base psm3 {dpi}dpi", memo["first"])
    else:
        first = attempt(f"base psm3 {dpi}dpi", image, 3, dpi)
        if memo is not None and first is not None and not timed_out:
            memo.clear()
            memo.update(dpi=dpi, first=first, turn=0, upright=None, oriented=False)

    # Orientation. A sideways or upside-down scan reads as scattered fragments (or as clean text only by luck); one read per
    # candidate turn, chosen from the first read's own evidence, finds the upright page, which then IS the page for every
    # later step (the high-resolution renders, the machine-readable zone crop, the second engine) and whose turn is recorded
    # for the sending step. A page that reads fine pays nothing; a page confirmed upright skips the ladder's turned reads.
    plan: tuple[int, ...] = ()
    if remembered:
        oriented, turn = bool(memo["oriented"]), int(memo["turn"])
        if turn:
            image = _turn(image, turn)
            owned.append(image)
            best, best_name = OCRRead("", 0, "No readable text was found; the page is not confirmed blank."), ""
            candidates.clear()
            first = record(f"upright{turn} psm3 {dpi}dpi", memo["upright"])
    elif first is not None and not timed_out and owned is not None:
        plan, oriented = _orientation_plan(first, image.size)
        # A sideways scan can yield a few confident horizontal fragments from stamps or borders.
        # Try both quarter turns before those fragments settle the page or consume the OCR budget.
        sparse_probe = (first.words < 12 and first.good_words < 12
                        and classify_page(first.text).document_type in {"unknown", "other"}
                        and not kind_known(first.text))
        noisy_probe = (first.words >= 30 and first.confidence < 35 and not kind_known(first.text))
        if sparse_probe or noisy_probe:
            plan = (90, 270, 180) if noisy_probe else (90, 270)
        if plan:
            oriented = not sparse_probe
            probe: OCRRead | None = None
            probe_turn, probe_image = 0, None
            for angle in plan:
                remaining = deadline - time.monotonic()
                if remaining <= 0.3:
                    break
                turned = _turn(image, angle)
                read = _tesseract(turned, command, languages, remaining, psm=3, dpi=dpi)
                tried.append(f"probe{angle} psm3 {dpi}dpi")
                if sparse_probe and not kind_known(read.text) and deadline - time.monotonic() > 0.5:
                    interior = _bordered_interior(turned)
                    if interior is not None:
                        with turned.crop(interior) as cropped:
                            framed = _tesseract(cropped, command, languages, max(0.1, deadline - time.monotonic()), psm=6, dpi=dpi)
                        tried.append(f"probe{angle} frame interior psm6")
                        if kind_known(framed.text) and framed.good_words > read.good_words:
                            x, y, right, bottom = interior
                            def page_box(left, top, r, b):
                                return ((x + left * (right-x)) / turned.width, (y + top * (bottom-y)) / turned.height,
                                        (x + r * (right-x)) / turned.width, (y + b * (bottom-y)) / turned.height)
                            for line in framed.lines:
                                line.box = page_box(*line.box)
                            framed.items = [(*page_box(*item[:4]), *item[4:]) for item in framed.items]
                            read = framed
                if read.retryable and "time limit" in read.reason:
                    timed_out = True
                # A correctly oriented ID can have fewer words than a dense page of noise.
                verified_id = noisy_probe and any(classification_evidence(read.text).values())
                if read.text.strip() and (verified_id or probe is None or _better(read, probe)):
                    if probe_image is not None:
                        probe_image.close()
                    probe, probe_turn, probe_image = read, angle, turned
                    if verified_id:
                        break
                else:
                    turned.close()
            if probe is not None:
                if sparse_probe or noisy_probe:
                    adopt = probe.good_words >= max(6, first.good_words + 4) and (
                        classify_page(probe.text).document_type in {"passport", "aadhaar", "resume"} or kind_known(probe.text))
                    if noisy_probe and any(classification_evidence(probe.text).values()):
                        adopt = True
                elif len(plan) == 2:   # sideways: the right turn is known, only its direction was in question
                    adopt = probe.good_words >= 0.6 * first.good_words or probe.confidence >= first.confidence - 15
                else:                # upside down: only a clearly better read moves the page
                    adopt = probe.good_words >= max(5, 1.5 * first.good_words) and probe.confidence > first.confidence + 10
                if adopt:
                    oriented = True
                    turn, image = probe_turn, probe_image
                    owned.append(probe_image)
                    best, best_name = OCRRead("", 0, "No readable text was found; the page is not confirmed blank."), ""
                    candidates.clear()
                    first = record(f"upright{turn} psm3 {dpi}dpi", probe)
                else:
                    probe_image.close()
        if memo is not None and "first" in memo:
            memo.update(turn=turn, upright=first if turn else None, oriented=oriented)
    if turn:   # the renders of the page that later steps ask for come out turned like the page the reads were made on
        plain_render, plain_color = render, render_color
        render = None if plain_render is None else (lambda resolution: _upright(plain_render(resolution), turn, release))
        render_color = None if plain_color is None else (lambda resolution: _upright(plain_color(resolution), turn, release))
    mrz_pending = first is not None and _mrz_pending(first.text)
    script_used = ""
    script_read: OCRRead | None = None

    def base_notes(extra: dict) -> dict:
        return {**extra, **({"rotation": turn} if turn else {}), **({"script": script_used} if script_used else {})}

    if fast and first is not None:
        # The quick first look of a two-pass inspection: one Tesseract call (and the turn, when the page lay sideways),
        # whatever it read. Pages that turn out unclassified are read again with the full ladder.
        first.setting, first.variants, first.raw_confidence = tried[0], list(tried), first.confidence
        first.notes = base_notes({"engine": "tesseract", "stopped": "fast"})
        return first
    # Script. A page that English reads as noise (an Arabic card, a Tamil certificate) and that the English read could not
    # classify is looked at in the script it is written in. Pages that read well, or that already classified, never get here.
    if script_packs and first is not None and not timed_out and script_pass.poor_read(first):
        try:
            try:
                settled_in_english = (need_more is not None and len(first.text.strip()) >= 40 and not need_more(first.text)
                                      and classify_page(first.text).document_type != "unknown")
            except Exception:
                settled_in_english = False
            if not settled_in_english:
                pack = ""
                sheet = script_pass.stack_lines(image, script_pass.garbled_lines(first, image.size))
                if sheet is not None:
                    try:
                        remaining = deadline - time.monotonic()
                        if remaining > 0.5:
                            probe = _tesseract(sheet, command, script_probe, min(remaining, 10.0), psm=6, dpi=dpi)
                            tried.append("script probe")
                            counts, latin = script_pass.count_scripts(probe.items)
                            pack = script_pass.choose(counts, latin, list(script_packs))
                    finally:
                        sheet.close()
                pack_languages = _usable_languages(command, f"{pack}+eng") if pack else ""
                remaining = deadline - time.monotonic()
                if pack_languages and pack in pack_languages.split("+") and remaining > 0.5:
                    again = _tesseract(image, command, pack_languages, remaining, psm=3, dpi=dpi)
                    tried.append(f"script {pack} psm3 {dpi}dpi")
                    if script_pass.adopt(again, first):
                        languages, script_used, script_read = pack_languages, pack, again
                        best, best_name = OCRRead("", 0, "No readable text was found; the page is not confirmed blank."), ""
                        candidates.clear()
                        first = record(f"script {pack} psm3 {dpi}dpi", again)
                        if first.confidence >= script_pass.STOP_CONFIDENCE and first.words >= script_pass.STOP_MIN_WORDS and not mrz_pending and not identity_hint(first.text):
                            # Read in its own script with confidence: the other settings (sparse, binarised) would only add stray
                            # glyphs in that script and cost seconds. An identity page keeps its targeted passes.
                            first.setting, first.variants, first.raw_confidence = tried[-1], list(tried), first.confidence
                            first.notes = base_notes({"engine": "tesseract", "stopped": "script"})
                            return first
        except Exception:   # an improvement only; never a reason to lose the English read
            log.debug("script pass failed", exc_info=True)
    small = bool(first and first.words >= 10 and 0 < first.text_height < _SMALL_TEXT_PX)
    covered = True
    if first and first.lines and first.text.strip():
        try:
            coverage = enhance.text_coverage(image, [l.box for l in first.lines])
        except Exception:  # a measure only; never a reason to fail the page
            coverage = None
        covered = coverage is None or coverage >= _MIN_COVERAGE
    needs_classification = need_more is not None
    if first and need_more is not None and first.text.strip() and not timed_out:
        try:
            decided = (len(first.text.strip()) >= 40 and not need_more(first.text)
                       and (_accepted(first) or classify_page(first.text).document_type != "unknown"))
        except Exception:
            decided = False
        needs_classification = not decided
        if decided and not mrz_pending and not (_accepted(first) and not small and covered):
            # Classified (or full of readable, plainly ordinary text) already: no other settings are tried.
            first.setting, first.variants, first.raw_confidence = tried[0], list(tried), first.confidence
            first.notes = base_notes({"engine": "tesseract", "stopped": "classified"})
            return first
        if not decided and not mrz_pending and covered and not small and _legible(first):
            # Unclassified, but read cleanly and with no sign of a passport or an Aadhaar card (the other side of a passport,
            # a letter, a form): other settings would only re-read the same words. The classifier takes it from its neighbours.
            first.setting, first.variants, first.raw_confidence = tried[0], list(tried), first.confidence
            first.notes = base_notes({"engine": "tesseract", "stopped": "legible"})
            return first
    if first and _accepted(first) and not small and covered and not needs_classification and not mrz_pending:
        first.setting, first.variants, first.raw_confidence = tried[0], list(tried), first.confidence
        first.notes = base_notes({"engine": "tesseract"})
        return first
    if problem is not None and not best.text.strip() and not timed_out:
        return problem

    ladder_start = time.monotonic()
    extra_lines: list[merge.Line] = []
    notes: dict = {"script": script_used} if script_used else {}
    engines_tried: list[str] = ["tesseract"]
    photo_like = False

    def can(limit: float = LADDER_SECONDS) -> bool:
        return not timed_out and deadline - time.monotonic() > 0.3 and time.monotonic() - ladder_start < limit

    def current() -> tuple[list, int, str, float, int, int]:
        if not candidates:
            return [], 0, "", 0.0, 0, 0
        lines, dropped = merge.merge_candidates(candidates)
        text, confidence, words, good = merge.summarise(lines)
        return lines, dropped, text, confidence, words, good

    def classified() -> bool:
        if need_more is None:
            return False
        text_so_far = current()[2] if candidates else best.text
        try:
            # Combining differently oriented text can bury a clear identity read under noise.
            if len(best.text.strip()) >= 40 and classify_page(best.text).document_type != "unknown" and not need_more(best.text):
                return True
            confidence = current()[3] if candidates else best.confidence
            return (len(text_so_far.strip()) >= 40 and not need_more(text_so_far)
                    and (confidence >= _ACCEPT_CONFIDENCE or classify_page(text_so_far).document_type != "unknown"))
        except Exception:
            return False

    def settled() -> bool:
        if classified():
            return True
        if need_more is not None:
            return False
        if not candidates:
            return _accepted(best)
        lines, _, _, confidence, words, _ = current()
        if confidence < _ACCEPT_CONFIDENCE or words < 3:
            return False
        try:
            coverage = enhance.text_coverage(image, [l.box for l in lines if l.frame == "page"])
        except Exception:
            coverage = None
        return coverage is None or coverage >= 0.4

    try:
        # Nearly nothing recognised and a big dark picture: look once for small print, then call it a photo.
        if first and first.words <= 3:
            try:
                photo_like = enhance.looks_like_photo(enhance.photo_metrics(image))
            except Exception:
                photo_like = False
        hi: Image.Image | None = None
        hi_dpi = OCR_HIGH_DPI

        def get_hi() -> Image.Image | None:
            nonlocal hi, hi_dpi
            if hi is None:
                if dpi >= OCR_HIGH_DPI or render is None:
                    hi, hi_dpi = image, dpi
                else:
                    hi = render(OCR_HIGH_DPI)
                    opened.append(hi)
            return hi

        def red_flat() -> Image.Image | None:
            """The background-flattened red channel of the page at the high resolution, or None without a colour render.

            A colour render is three bytes per pixel, so it is the one bitmap that must not sit next to the grey high
            resolution render: that one is freed first (``get_hi`` renders it again if a later step needs it) and the
            colour render is freed as soon as its red channel is out. Only the page itself and one render are alive."""
            nonlocal hi
            if render_color is None:
                return None
            if hi is not None and hi is not image:
                opened[:] = [o for o in opened if o is not hi]
                free(hi)
                hi = None
            rgb = render_color(OCR_HIGH_DPI)
            try:
                red = enhance.red_channel(rgb)
            finally:
                if rgb is not image:
                    free(rgb)
            try:
                return enhance.cv_flatten(red) if enhance.has_cv() else enhance.flatten_background(red)
            finally:
                if red is not rgb and red is not image:
                    red.close()

        if first is not None and (first.confidence < 45 or first.words < 3) and not photo_like and can():
            attempt("orientation psm1", image, 1, dpi)

        # Check orientation before expensive enhancements consume the page window. Sideways text can
        # produce zero words or several confident fragments; neither is evidence that it is upright.
        # Each attempt shares the original page deadline, and a classified/clear read stops the turns.
        if not photo_like and not settled() and not timed_out and not oriented:
            for angle in (90, 270, 180):
                if timed_out or deadline - time.monotonic() <= 0.3:
                    break
                turned = image.rotate(angle, expand=True, fillcolor=255)
                try:
                    rotated = attempt(f"rotate{angle} psm3", turned, 3, dpi, frame=f"rot{angle}")
                    # A sheet can hold several cards facing different directions. A block read can find
                    # the upright card even when automatic page layout follows the other card's text.
                    if need_more is not None and not classified() and not timed_out and deadline - time.monotonic() > 0.3:
                        rotated = attempt(f"rotate{angle} psm6", turned, 6, dpi, frame=f"rot{angle}")
                finally:
                    turned.close()
                if classified() or (need_more is None and rotated is not None and _accepted(rotated) and rotated.words >= 8):
                    break

        # The second local engine reads what Tesseract could not (photos of cards, textured backgrounds).
        if not timed_out and not settled() and second_opinion.available():
            opinion = second_opinion.read_image(image, deadline=_second_deadline(deadline))
            engines_tried.append("rapidocr")
            # The second engine's run is not charged to the page window that Tesseract's later steps share.
            deadline = min(hard_deadline or float("inf"), deadline + opinion.seconds)
            if opinion.lines:
                tried.append("rapidocr")
                candidates.append(merge.Candidate("rapidocr", opinion.lines, merge.read_score(
                    opinion.confidence, opinion.words, "\n".join(l.text for l in opinion.lines))))
            elif opinion.error:
                notes["second_engine"] = opinion.error[:80]
                if opinion.deferred:
                    notes["second_engine_deferred"] = True
        ladder_start = time.monotonic()

        if small and render is not None and can():
            base = get_hi()
            if base is not None:
                attempt("small-print psm3", base, 3, hi_dpi)

        # A photographed card on a darker surface: cut it out and straighten it.
        if not photo_like and can() and not settled():
            try:
                quad = enhance.cv_document_quad(image) if enhance.has_cv() else enhance.find_document_quad(image)
            except Exception:
                quad = None
            base = get_hi() if quad else None
            if quad and base is not None:
                factor = base.width / image.width
                corners = [(x * factor, y * factor) for x, y in quad[0]]
                crop = enhance.cv_warp(base, corners) if enhance.has_cv() else enhance.crop_to_document(base, corners)
                opened.append(crop)
                if crop.width < 1800:
                    crop = enhance.upscale(crop, min(2.5, 1800 / crop.width))
                    opened.append(crop)
                notes["card_found"] = True
                if second_opinion.available() and not timed_out:
                    opinion = second_opinion.read_image(crop, deadline=_second_deadline(deadline), frame="card")
                    deadline = min(hard_deadline or float("inf"), deadline + opinion.seconds)
                    if opinion.deferred:
                        notes["second_engine"] = opinion.error[:80]
                        notes["second_engine_deferred"] = True
                    if opinion.lines:
                        tried.append("card-crop rapidocr")
                        candidates.append(merge.Candidate("card-crop rapidocr", opinion.lines, merge.read_score(
                            opinion.confidence, opinion.words, "\n".join(l.text for l in opinion.lines))))
                flat = enhance.cv_flatten(crop) if enhance.has_cv() else enhance.flatten_background(crop)
                opened.append(flat)
                attempt("card-crop psm11", flat, 11, hi_dpi, frame="card", sparse=True)
                if can() and not settled():
                    attempt("card-crop psm6", flat, 6, hi_dpi, frame="card")

        for name, kind, psm in (_LADDER[:1] if photo_like else _LADDER):
            if not can() or settled():
                break
            if kind == "redflat":
                prepared = red_flat()
                if prepared is None:
                    continue
                opened.append(prepared)
                attempt(f"{name} psm{psm}", prepared, psm, hi_dpi, sparse=psm in (11, 12))
                continue
            base = get_hi()
            if base is None:
                break
            prepared = _prepare(kind, base, None)
            if prepared is None:
                continue
            if prepared is not base:
                opened.append(prepared)
            attempt(f"{name} psm{psm}", prepared, psm, hi_dpi, sparse=psm in (11, 12))

        # A tilted page that the plain pass could not level by itself.
        if not photo_like and can() and not settled():
            skew = enhance.cv_deskew_angle(image) if enhance.has_cv() else _skew_angle(image)
            base = get_hi() if skew else None
            if skew and base is not None:
                level = base.rotate(skew, resample=Image.BICUBIC, expand=True, fillcolor=255)
                opened.append(level)
                attempt("deskew psm3", level, 3, hi_dpi, frame="deskew")

        # Targeted passes: a passport's machine-readable zone, and an Aadhaar number.
        special_start = time.monotonic()
        lines, _, text, _, _, _ = current()
        mrz_state = validators.find_mrz(text) if text else None
        if text and not timed_out and (mrz_state is None or not mrz_state.valid) \
                and (_MRZ_CUE.search(text) or text.count("<") >= 3):
            base = get_hi()
            if base is not None:
                band = None
                for line in lines:
                    if line.frame == "page" and line.text.count("<") >= 3:
                        band = (max(0.0, line.box[1] - 0.08), min(1.0, line.box[3] + 0.12))
                        break
                top, bottom = band or (0.6, 1.0)
                crop = base.crop((0, int(top * base.height), base.width, int(bottom * base.height)))
                opened.append(crop)
                best_zone, best_checks = None, sum(mrz_state.checks.values()) if mrz_state is not None else -1
                # Looks at the zone, cheapest first: Tesseract restricted to the MRZ alphabet (a fraction of a second on the
                # strip), background-flattened and plain, then the second engine (seconds) only when neither gave a valid zone.
                for label, psm, prep in (("flat", 6, enhance.cv_flatten if enhance.has_cv() else enhance.flatten_background),
                                         ("plain", 11, None),
                                         ("rapid", 0, None)):
                    if timed_out or (label != "rapid" and time.monotonic() - special_start > SPECIAL_SECONDS):
                        break
                    if label == "rapid":
                        if not second_opinion.available():
                            continue
                        opinion = second_opinion.read_image(crop, deadline=_second_deadline(deadline), frame="mrz")
                        deadline = min(hard_deadline or float("inf"), deadline + opinion.seconds)
                        if opinion.deferred:
                            notes["second_engine"] = opinion.error[:80]
                            notes["second_engine_deferred"] = True
                        tried.append("mrz rapidocr")
                        zone_lines = opinion.lines
                    else:
                        prepared = prep(crop) if prep else crop
                        if prepared is not crop:
                            opened.append(prepared)
                        read = attempt(f"mrz {label} psm{psm}", prepared, psm, hi_dpi, frame="mrz", config=_MRZ_CONFIG)
                        if read is None or not read.lines:
                            continue
                        zone_lines = read.lines
                    zone = [merge.Line(merge.normalise_mrz_line(l.text), l.conf, l.words, l.box, "mrz", engine=l.engine)
                            for l in zone_lines if len(merge.compact(l.text)) >= 28]
                    fresh = validators.find_mrz(chr(10).join(l.text for l in zone))
                    if fresh is not None and sum(fresh.checks.values()) > best_checks:
                        best_zone, best_checks = zone, sum(fresh.checks.values())
                    if fresh is not None and fresh.valid:
                        break
                if best_zone:
                    extra_lines.extend(best_zone)
                    notes["mrz_pass"] = True
        if text and not timed_out and not any(r.valid for r in validators.find_aadhaar_numbers(text)) \
                and (_AADHAAR_HINT.search(text) or len(re.findall(r"(?<!\d)(?!(?:19|20)\d\d)\d{4}(?!\d)", text)) >= 2) \
                and time.monotonic() - special_start < SPECIAL_SECONDS + 1.0:
            base = get_hi()
            if base is not None:
                prepared = enhance.flatten_background(base)
                opened.append(prepared)
                read = attempt("aadhaar-digits psm11", prepared, 11, hi_dpi, frame="digits", config=_DIGIT_CONFIG, sparse=True)
                if read is not None and read.items:
                    regrouped = merge.regroup_words(read.items, "digits")
                    found = validators.find_aadhaar_numbers("\n".join(l.text for l in regrouped))
                    good_numbers = [n for n in found if n.valid]
                    if good_numbers and not any(n.number in re.sub(r"\D", "", text) for n in good_numbers):
                        for n in good_numbers[:2]:
                            extra_lines.append(merge.Line(f"{n.number[:4]} {n.number[4:8]} {n.number[8:]}", 90.0, 3,
                                                          (0.0, 0.0, 0.0, 0.0), "digits"))
                        notes["aadhaar_pass"] = True
    finally:
        for extra in opened:
            if extra is not image:
                free(extra)

    lines, dropped, text, confidence, words, good = current()
    if extra_lines:
        if any(l.frame == "mrz" for l in extra_lines):
            lines = [l for l in lines if l.text.count("<") < 3] + [l for l in extra_lines if l.frame == "mrz"]
        lines = lines + [l for l in extra_lines if l.frame == "digits"]
        text, confidence, words, good = merge.summarise(lines)
    kept_engines = {l.engine for l in lines}
    notes.update({"noise_lines_dropped": dropped, "seconds": round(time.monotonic() - started, 2),
                  "engine": "both" if len(kept_engines) > 1 else (next(iter(kept_engines)) if kept_engines else "tesseract")})

    # The merged read replaces the single best read unless it lost real text.
    use_merged = bool(lines) and len(text.strip()) >= min(40, len(best.text.strip()))
    if need_more is not None and classify_page(best.text).document_type != "unknown" and classify_page(text).document_type == "unknown":
        use_merged = False
    if script_read is not None and good < 1.15 * script_read.good_words:
        # The page was read in its own script. Later reads of other kinds (sparse, binarised) only add stray glyphs in that script
        # (and inflate the word count with them), so only a merged text clearly better than the script read replaces it.
        use_merged, best, best_name = False, script_read, f"script {script_used} psm3 {dpi}dpi"
    if use_merged:
        result = OCRRead(text, confidence, words=words, good_words=good, text_height=best.text_height, lines=lines)
    else:
        result = best
    result.setting = best_name if not use_merged or len(candidates) <= 1 else "merged"
    result.variants = list(tried)
    result.raw_confidence = best.confidence
    orientation = re.match(r"rotate(90|180|270)\b", best_name)
    if turn:
        notes["rotation"] = turn
    elif orientation:
        notes["rotation"] = int(orientation.group(1))
    result.notes = notes
    length = len(result.text.strip())
    if timed_out and not (length >= 40 and (result.confidence >= 45 or (length >= 150 and result.confidence >= 25))):
        return OCRRead(result.text, 0, "Local OCR reached the page or document time limit.", retryable=True,
                       variants=list(tried))
    if not result.text.strip() and problem is not None:
        return problem
    # A picture reads as nothing at all, or as a scatter of symbols and fragments from its texture (no real words).
    if (sum(c.isalnum() for c in result.text) < 15 and first is not None and first.words <= 3) or (_real_words(result.text) < _PHOTO_MAX_WORDS and not _has_identity(result.text)):
        try:
            metrics = enhance.photo_metrics(image)
            empty = sum(c.isalnum() for c in result.text) < 15 and first is not None and first.words <= 3
            # Noise only (some text but no real words) must look like a picture (big AND dark, not just one of them) and
            # carry almost no text; a pale tinted document page (a passport address page), a dark scan of a short
            # certificate or a sparse stamped page is not enough.
            result.photo = (photo_like or enhance.looks_like_photo(metrics)) if empty else (
                _photo_like_page(metrics) and _almost_no_text(result.text))
        except Exception:
            result.photo = False
    return result


def _merge_native(native: str, ocr: str, usable: bool) -> str:
    """Page text from both sources. Nothing the embedded layer says is lost."""
    if usable:
        return native + "\n" + ocr if native not in ocr else ocr
    squashed = re.sub(r"\s+", " ", ocr).casefold()
    extra: list[str] = []
    for line in native.splitlines():
        line = line.strip()
        words = line.split()
        if sum(c.isalnum() for c in line) < 4 or any(c == "\ufffd" or unicodedata.category(c) in {"Cc", "Cs", "Co", "Cn"} for c in line):
            continue
        if words and sum(len(word) == 1 for word in words) / len(words) > 0.5:
            continue
        if re.sub(r"\s+", " ", line).casefold() not in squashed:
            extra.append(line)
    return ocr + ("\n" + "\n".join(extra) if extra else "")


def _word_pdf(data: bytes, suffix: str, deadline: float) -> bytes:
    command = _find_libreoffice()
    if not command:
        raise InspectionError("We cannot open Word documents on this server right now. Save the document as a PDF and upload that instead.", retryable=True)
    with tempfile.TemporaryDirectory(prefix="crm-word-inspection-") as directory:
        root = Path(directory)
        source = root / f"document.{suffix}"
        source.write_bytes(data)
        try:
            result = subprocess.run(
                [command, f"-env:UserInstallation={(root / 'profile').as_uri()}", "--headless",
                 "--norestore", "--convert-to", "pdf", "--outdir", str(root), str(source)],
                capture_output=True, timeout=max(0.01, min(120, deadline - time.monotonic())),
                check=False, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except (OSError, subprocess.TimeoutExpired):
            raise InspectionError("We could not convert this Word document. Save it as a PDF and upload that instead.", retryable=True) from None
        output = root / "document.pdf"
        if result.returncode or not output.is_file():
            raise InspectionError("We could not convert this Word document. Save it as a PDF and upload that instead.")
        return output.read_bytes()


def _flatten(frame: Image.Image) -> Image.Image:
    """An upright RGB/greyscale copy of one image frame; transparency becomes white paper."""
    upright = ImageOps.exif_transpose(frame)
    if upright.mode in ("RGBA", "LA") or "transparency" in upright.info:
        rgba = upright.convert("RGBA")
        paper = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        return Image.alpha_composite(paper, rgba).convert("RGB")
    return upright.convert("L" if upright.mode in ("1", "L") else "RGB")


def _normalize(data: bytes, deadline: float) -> tuple[bytes, str]:
    if not data:
        raise InspectionError("The file you uploaded is empty.")
    if b"%PDF-" in data[:1024]:
        return data, "pdf"
    if data.startswith(b"PK"):
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                if "word/document.xml" in archive.namelist():
                    return _word_pdf(data, "docx", deadline), "docx"
        except zipfile.BadZipFile:
            pass
    if data.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        return _word_pdf(data, "doc", deadline), "doc"
    try:
        with Image.open(io.BytesIO(data)) as image:
            source_format = (image.format or "image").lower()
            frames = getattr(image, "n_frames", 1)
            # Every frame of a multi-page TIFF is a page. Other multi-frame images
            # (animations, burst photos) are not documents.
            if frames != 1 and source_format != "tiff":
                raise InspectionError("This image has several frames, which we cannot read. Save every frame in one multi-page PDF and upload that.")
            if frames > _MAX_IMAGE_FRAMES:
                raise InspectionError(f"This image has more than {_MAX_IMAGE_FRAMES} frames, which is too many to read.")
            with fitz.open() as picture:
                for index in range(frames):
                    image.seek(index)
                    if image.width * image.height > 40_000_000:
                        raise InspectionError("This image is too large to read. Make it smaller and upload it again.")
                    image.load()
                    with _flatten(image) as upright:
                        width, height = upright.size
                        normalized = io.BytesIO()
                        upright.save(normalized, format="PNG")
                    page = picture.new_page(width=width * 72 / 300, height=height * 72 / 300)
                    page.insert_image(page.rect, stream=normalized.getvalue())
                return picture.tobytes(deflate=True, no_new_id=True), source_format
    except InspectionError:
        raise
    except Exception:
        raise InspectionError("We cannot open this file. Upload a PDF, a Word document or a normal photo.") from None


def _default_workers() -> int:
    try:
        from app.core.config import get_settings

        return max(1, int(get_settings().ocr_page_workers))
    except Exception:
        return _DEFAULT_PAGE_WORKERS


_PHOTO_MAX_WORDS = 8  # a picture page yields a few stray "words" from its texture; a document page yields dozens


def _has_identity(text: str) -> bool:
    """A checksum-valid Aadhaar number / passport MRZ, or a text the classifier already recognises: a sparse ID card."""
    ev = classification_evidence(text or "")
    return bool(ev["passport"] or ev["aadhaar"] or classify_page(text or "").document_type != "unknown")


_PHOTO_TEXT_WORDS = 5    # a photo page has fewer real words than this ...
_PHOTO_TEXT_CHARS = 60   # ... and fewer letters and digits than this: more is a page of text, whatever it looks like


def _almost_no_text(text: str) -> bool:
    """Whether the OCR text of a page is so thin that the page can only be a picture (stray fragments from its texture)."""
    return _real_words(text) < _PHOTO_TEXT_WORDS and sum(c.isalnum() for c in text or "") < _PHOTO_TEXT_CHARS


def _photo_like_page(metrics: dict) -> bool:
    """Big AND dark: both of the thresholds enhance.looks_like_photo accepts either of. A passport address page is tinted
    (non-paper) without being dark; a dark scan of a document is dark without covering the sheet."""
    return metrics["dark"] >= 0.04 and metrics["nonpaper"] >= 0.30


def _real_words(text: str) -> int:
    """How many words of four or more letters in this OCR text look like real words (a vowel, no run of consonants or
    tripled letter). Texture in a photograph reads as symbols and short fragments, so it scores near zero."""
    count = 0
    for word in re.findall(r"[A-Za-z]{4,}", text or ""):
        if re.search(r"[aeiouAEIOU]", word) and not re.search(r"[b-df-hj-np-tv-zB-DF-HJ-NP-TV-Z]{5,}", word) and not re.search(r"(.)\1\1", word):
            count += 1
    return count


class _PageReader:
    """Reads the pages of one PDF, any number at a time.

    PyMuPDF is not thread safe, so every use of the document is serialised by one lock;
    that is only text extraction and rendering (milliseconds). The slow part, Tesseract,
    runs in a separate process per page outside the lock. A page's bitmaps exist only
    inside the worker that reads it, so at most ``2 * workers`` are alive at once.
    """

    def __init__(self, document, *, command, languages, page_timeout, deadline, image_source, need_more=None,
                 script_packs: tuple[str, ...] = (), script_probe: str = ""):
        self.need_more = need_more
        self.script_packs = script_packs
        self.script_probe = script_probe
        self.fast = False
        self.document = document
        self.command = command
        self.languages = languages
        self.page_timeout = page_timeout
        self.deadline = deadline
        self.image_source = image_source
        self.lock = threading.Lock()
        self.retried: set[int] = set()
        # The page box of each page being read (set by ``_read`` for the duration of its ``_ocr``).
        self.boxes: dict[int, object] = {}
        # Per OCR'd page: how it was read (settings, confidence, flags). Numbers and booleans only.
        self.details: dict[int, dict] = {}
        # Per page: what the quick look found out (its first read and the page's orientation), for the full read after it.
        self.memos: dict[int, dict] = {}

    def _skipped(self, number: int, reason: str) -> InspectedPage:
        return InspectedPage(number, "unread", "unknown", "not_processed", "", reason=reason)

    def _render(self, index: int, dpi: float) -> Image.Image:
        with self.lock:
            pixmap = self.document[index].get_pixmap(dpi=dpi, colorspace=fitz.csGRAY, alpha=False)
            return Image.frombytes("L", (pixmap.width, pixmap.height), pixmap.samples)

    def _render_color(self, index: int, dpi: float) -> Image.Image:
        with self.lock:
            pixmap = self.document[index].get_pixmap(dpi=dpi, colorspace=fitz.csRGB, alpha=False)
            return Image.frombytes("RGB", (pixmap.width, pixmap.height), pixmap.samples)

    def _page_dpi(self, rect) -> int:
        if self.image_source:
            # Photos and scans uploaded as images: keep their own resolution, but never
            # read a small picture below 1800 px or a huge one above 3300 px on the long side.
            long_inches = max(rect.width, rect.height) / 72
            return max(72, round(max(1800, min(long_inches * 300, 3300)) / long_inches))
        return OCR_BASE_DPI

    @staticmethod
    def _fit_dpi(rect, dpi: float) -> int:
        """The resolution to render a page at: ``dpi`` itself, or lower when the page box is so large that ``dpi`` would
        exceed the pixel budget. Phone and scanner apps often write a photo's pixel size as points (a 2400x3200 px
        picture becomes a 2400x3200 pt page), and such a page reads cleanly at a lower resolution because its content
        is as large as its box. Only a box too big even at the floor is refused."""
        area = max(rect.width * rect.height, 1.0)
        ceiling = math.floor(72 * math.sqrt(_MAX_RENDER_PIXELS / area))
        if ceiling >= dpi:
            return int(dpi)
        if ceiling < _MIN_RENDER_DPI:
            raise InspectionError("This page is too large to read. Save it at a standard page size and upload it again.")
        return ceiling

    def read(self, index: int) -> InspectedPage:
        number = index + 1
        if time.monotonic() >= self.deadline:
            return self._skipped(number, "Reading this document went over the time limit.")
        try:
            return self._read(index, number)
        except Exception as exc:
            reason = str(exc) if isinstance(exc, InspectionError) else "We could not read this page. Save the document as a new PDF and upload it again."
            return InspectedPage(number, "unread", "unknown", "failed", "", reason=reason)

    def _read(self, index: int, number: int) -> InspectedPage:
        with self.lock:
            page = self.document[index]
            text = page.get_text("text", sort=True).strip()
            rect = page.rect
            area = rect.get_area()
            image_rects = [fitz.Rect(info["bbox"]) & rect for info in page.get_image_info()]
            image_area = sum(max(0.0, r.get_area()) for r in image_rects)
            native_usable = _usable_native(text)
            mixed_page = image_area > 0 and image_area >= area * 0.2
            if mixed_page and native_usable:
                # A scan that already carries its own text layer is covered by that layer;
                # a header over a picture is not.
                inside = sum(
                    any(r.contains(fitz.Point((w[0] + w[2]) / 2, (w[1] + w[3]) / 2)) for r in image_rects)
                    for w in page.get_text("words")
                )
                if inside / (image_area / 10_000) >= 1.5:
                    mixed_page = False
        if native_usable and not mixed_page:
            return InspectedPage(number, "read", "unknown", "native_text", text, 1.0)
        dpi = self._fit_dpi(rect, self._page_dpi(rect))
        with _GAUGE.hold():
            image = self._render(index, dpi)
            try:
                if _blank(image):
                    return InspectedPage(number, "blank", "other", "rendered_blank", "", 1.0,
                                         "The rendered page is uniformly near-white.")
                page_started = time.monotonic()
                # The page box goes to ``_ocr`` through the reader (not as an argument), so a subclass or fake that keeps
                # the three-argument ``_ocr(index, image, dpi)`` signature still works.
                self.boxes[index] = rect
                try:
                    read = self._ocr(index, image, dpi)
                finally:
                    self.boxes.pop(index, None)
            finally:
                image.close()
        self.details[number] = {
            "confidence": round(read.confidence / 100, 3), "raw_confidence": round(read.raw_confidence / 100, 3),
            "setting": read.setting, "variants": list(read.variants), "words": read.words,
            "seconds": round(time.monotonic() - page_started, 2), **read.notes,
        }
        if read.photo and not read.retryable and (len(read.text.strip()) < 40 or (_almost_no_text(read.text) and not _has_identity(read.text))):
            # A picture with next to no text (a passport photo page, the photo side of a card): it carries nothing to
            # read, so it is accounted for as such and never holds the document back. What little text it has is kept
            # (classification can still use a real word or two); stray symbols are not.
            kept = read.text.strip() if _real_words(read.text) >= 1 and sum(c.isalnum() for c in read.text) >= 15 else ""
            return InspectedPage(number, "blank", "other", "photo_no_text", kept, 1.0,
                                 "Photo / no text: this page is a picture with almost no text to read.")
        # A poor scan or a photo of a page reads at low average confidence yet still yields real text. A page with a
        # substantial amount of it is kept (its confidence stays low) and classified on the evidence it holds: the
        # classifier needs structure (a machine-readable zone, issuer and number ...), so noise cannot pass for a document.
        text_length = len(read.text.strip())
        usable = text_length >= 40 and (read.confidence >= 45 or (text_length >= 150 and read.confidence >= 25))
        combined = _merge_native(text, read.text, native_usable) if text else read.text
        result = InspectedPage(
            number, "read" if usable else "unread", "unknown",
            "native_text+tesseract" if native_usable else "tesseract",
            combined, read.confidence / 100, read.reason if not usable else "",
        )
        if not usable and not result.reason:
            tried = len(read.variants)
            result.reason = (f"No readable text on this page after {tried} reading settings"
                             if tried > 1 else "We could not read enough text on this page")
            result.reason += ". The print may be too faint, blurred or small, or in a script this reader does not have. Check it, or upload a clearer copy."
        return result

    def _ocr(self, index: int, image: Image.Image, dpi: int) -> OCRRead:
        rect = self.boxes.get(index)
        # Every extra render holds one slot of the bitmap gauge until it is released (``release``) or the page is done.
        holds: dict[int, _BitmapGauge._Hold] = {}

        def fit(resolution: int) -> int:
            # The higher-resolution renders of an oversized page stay inside the pixel budget too.
            return self._fit_dpi(rect, resolution) if rect is not None else resolution

        def rendered(make, resolution: int) -> Image.Image:
            hold = _GAUGE.hold()
            hold.__enter__()
            try:
                extra = make(index, fit(resolution))
            except BaseException:
                hold.__exit__()
                raise
            stale = holds.pop(id(extra), None)  # an earlier image of that id was freed without being released
            if stale is not None:
                stale.__exit__()
            holds[id(extra)] = hold
            return extra

        def render(resolution: int) -> Image.Image:
            return rendered(self._render, resolution)

        def render_color(resolution: int) -> Image.Image:
            return rendered(self._render_color, resolution)

        def release(extra: Image.Image) -> None:
            hold = holds.pop(id(extra), None)
            if hold is not None:
                hold.__exit__()

        read = OCRRead("", 0)
        try:
            for attempt in (1, 2):
                window = min(self.deadline, time.monotonic() + self.page_timeout)
                read = _ocr_image(image, command=self.command, languages=self.languages, deadline=window,
                                  render=render, dpi=dpi, render_color=render_color, hard_deadline=self.deadline,
                                  need_more=(lambda text: self.need_more(text, index)) if self.need_more else None,
                                  fast=self.fast, release=release, memo=self.memos.setdefault(index, {}),
                                  script_packs=self.script_packs, script_probe=self.script_probe)
                # Sparse layout can turn the texture of a sideways ID into hundreds of
                # low-confidence words. Recover the print against its local background.
                if (read.words >= 30 and read.confidence < 40
                        and classify_page(read.text).document_type in {"unknown", "other"}
                        and not kind_known(read.text)):
                    for angle in (90, 270):
                        remaining = window - time.monotonic()
                        if remaining < 0.5:
                            break
                        with _turn(image, angle) as turned, enhance.cv_adaptive(turned, block=17, offset=6) as binary:
                            recovered = _tesseract(binary, self.command, self.languages, remaining, psm=11, dpi=dpi)
                        name = f"rotate{angle} adaptive psm11"
                        read.variants.append(name)
                        if (recovered.confidence >= 25 and len(recovered.text.strip()) >= 150
                                and classify_page(recovered.text).document_type == "passport"):
                            recovered.setting = name
                            recovered.variants = list(read.variants)
                            recovered.raw_confidence = recovered.confidence
                            recovered.notes = {**read.notes, "rotation": angle, "engine": "tesseract"}
                            read = recovered
                            break
                if not read.retryable or time.monotonic() >= self.deadline:
                    break
                if attempt == 1:
                    self.retried.add(index + 1)
        finally:
            for hold in holds.values():
                hold.__exit__()
            holds.clear()
        return read

    def reread(self, index: int, page: InspectedPage, languages: str) -> InspectedPage:
        """``page`` read once more with ``languages`` (the extra script packs of an ID card).

        One plain Tesseract call on the page as it was first read (turned the same way). The new text replaces the old only
        when it is no worse: it must share a valid Aadhaar number with the first read (when that found one), still look
        like an Aadhaar, lose no real amount of text and not read at clearly lower confidence. Otherwise the first read
        stands. Never raises.
        """
        number = index + 1
        if time.monotonic() >= self.deadline:
            return page
        try:
            with self.lock:
                rect = self.document[index].rect
            dpi = self._fit_dpi(rect, self._page_dpi(rect))
            started = time.monotonic()
            with _GAUGE.hold():
                image = self._render(index, dpi)
                try:
                    turn = int(self.details.get(number, {}).get("rotation") or 0)
                    if turn:
                        turned, image = image, image.rotate(turn, expand=True, fillcolor=255)
                        turned.close()
                    window = min(self.deadline, started + self.page_timeout)
                    read = _tesseract(image, self.command, languages, window - time.monotonic(), psm=3, dpi=dpi)
                finally:
                    image.close()
            seconds = round(time.monotonic() - started, 2)
        except Exception:
            return page
        if not read.text.strip() or read.reason:
            return page
        before = {n.number for n in validators.find_aadhaar_numbers(page.text) if n.valid}
        after = {n.number for n in validators.find_aadhaar_numbers(read.text) if n.valid}
        old_size, new_size = len("".join(page.text.split())), len("".join(read.text.split()))
        better = (
            bool(read.text.strip()) and not read.reason and (not before or bool(before & after))
            and (classify_page(read.text).document_type == "aadhaar" or bool(after))
            and new_size >= 0.7 * old_size and read.confidence >= page.confidence * 100 - 3
        )
        self.details.setdefault(number, {}).update(indic_reread=better, indic_reread_seconds=seconds)
        if not better:
            return page
        text = read.text
        # A valid number only the first read found (a second card on the sheet) is kept: its line is carried over.
        for line in page.text.splitlines():
            if {n.number for n in validators.find_aadhaar_numbers(line) if n.valid} - after:
                text += "\n" + line
        return dataclasses.replace(page, text=text, confidence=read.confidence / 100)


def _scaled_budget(page_count: int, workers: int, page_timeout: float) -> float:
    """Seconds a document of this size is allowed: grows with the number of page rounds."""
    return 30.0 + 2.0 * page_timeout * math.ceil(page_count / max(1, workers))


def inspect_document(
    data: bytes, *, tesseract_cmd: str | None = None, languages: str = "eng",
    max_pages: int = 300, page_timeout: float = 20, document_timeout: float = 600,
    page_workers: int | None = None, need_more=needs_more_reading, two_pass: bool = True,
    on_first_pass=None, aadhaar_languages: str | None = None, script_languages: str | None = None,
) -> Inspection:
    """Inspect all pages without network, database, filename or nationality rules.

    ``need_more(page_text, page_index) -> bool`` decides, between reading steps, whether a page must still be read
    under other settings; by default the page classifier decides (a classified page, valid identity evidence or a plain
    full page of text stops the escalation). ``lambda text, index: True`` keeps the full ladder for every page.

    With ``two_pass`` (the default) every page first gets one quick Tesseract look; the pages are classified (with
    their neighbours) and only the pages that are still unclassified, unread, or inherited with a sign of an identity
    document are read again with the full ladder. ``two_pass=False`` reads every page completely in one go.

    ``on_first_pass(partial_inspection, provisional_classification, pages_to_read_again)`` is called once, from the
    calling thread, after the first look and before the second: the caller can already start sending the pages that are
    settled to the document reader while the rest are still being read. The partial inspection is only good for
    ``pdf_for_pages(..., allow_unresolved=True)``.

    Pages are read concurrently (``page_workers``, default from ``OCR_PAGE_WORKERS``) and
    always reported in page order. A page with a usable embedded text layer is not OCR'd;
    every other page is rendered lazily and read by Tesseract. ``document_timeout`` is the
    most a document may take; the effective limit shrinks for small documents.

    ``languages`` reads every page. Pages recognised as Aadhaar (bilingual cards: English plus the state language, which
    an English-only model turns into nonsense Latin letters) are read once more with ``aadhaar_languages`` (default:
    ``OCR_AADHAAR_LANGUAGES``, ``eng+tam``) and the better read kept. A page that English reads badly and cannot classify is
    read with the pack of its script (``script_languages``, default ``OCR_SCRIPT_LANGUAGES``: ara, tam, tel, hin, mal) when a
    probe of its garbled lines names one (``script_pass``); pages that read well are never touched by the extra packs.
    """
    if type(max_pages) is not int or max_pages < 1:
        raise InspectionError("The inspection page limit must be a positive integer.")
    if not all(math.isfinite(value) and value > 0 for value in (page_timeout, document_timeout)):
        raise InspectionError("Inspection time limits must be finite positive numbers.")
    if page_workers is not None and (type(page_workers) is not int or page_workers < 1):
        raise InspectionError("The number of page workers must be a positive integer.")
    started = time.monotonic()
    deadline = started + document_timeout
    normalized, source_format = _normalize(data, deadline)
    command = find_tesseract(tesseract_cmd)
    extra_languages = ""
    script_packs: tuple[str, ...] = ()
    script_probe = ""
    if command:
        languages = _usable_languages(command, languages)
        script_packs, script_probe = _installed_script_packs(
            command, _script_languages_setting() if script_languages is None else script_languages.strip())
        wanted_extra = _default_aadhaar_languages() if aadhaar_languages is None else aadhaar_languages.strip()
        if wanted_extra:
            extra_languages = _usable_languages(command, wanted_extra)
            if extra_languages == languages:  # nothing more to read with (a pack is missing, or the same packs)
                extra_languages = ""
    warnings: list[str] = []
    try:
        source = fitz.open(stream=normalized, filetype="pdf")
    except Exception:
        raise InspectionError("We cannot open this PDF. Save it again as a PDF without a password and try again.") from None
    with source:
        if source.needs_pass:
            raise InspectionError("Password-protected PDFs must be unlocked before you upload them.")
        count = source.page_count
        if not count:
            raise InspectionError("This document has no pages.")
        workers = max(1, min(page_workers or _default_workers(), 32, count))
        deadline = min(deadline, time.monotonic() + _scaled_budget(min(count, max_pages), workers, page_timeout))
        reader = _PageReader(source, command=command, languages=languages, page_timeout=page_timeout,
                             deadline=deadline, image_source=source_format in _IMAGE_FORMATS, need_more=need_more,
                             script_packs=script_packs, script_probe=script_probe)
        limit = min(count, max_pages)

        def read_all(indexes: list[int]) -> list[InspectedPage]:
            if workers == 1 or len(indexes) == 1:
                return [reader.read(index) for index in indexes]
            with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="crm-ocr") as pool:
                return [future.result() for future in [pool.submit(reader.read, index) for index in indexes]]

        two = two_pass and limit > 1 and need_more is not None
        reader.fast = two
        pages = read_all(list(range(limit)))
        first_look = time.monotonic() - started  # the quick look at every page (the whole read when not two-pass)
        if two:
            reader.fast = False
            provisional = classify_pages([p.text if p.status == "read" else "" for p in pages])
            # A kind whose checksum-valid evidence (MRZ, Verhoeff-valid Aadhaar number) has been found needs no deeper
            # look at the pages assigned to it by adjacency; without such evidence, those pages are read again.
            proven = {kind for page, verdict in zip(pages, provisional) if page.status == "read"
                      for kind, found in classification_evidence(page.text).items() if found}
            again = [
                index for index, (page, verdict) in enumerate(zip(pages, provisional))
                if page.method != "native_text" and page.status != "blank" and (
                    (page.status == "unread" and page.method not in ("not_processed", "failed"))
                    or (page.status == "read" and verdict.document_type == "unknown" and not kind_known(page.text))
                    or (page.status == "read" and verdict.inherited and identity_hint(page.text)
                        and verdict.document_type in ("passport", "aadhaar") and verdict.document_type not in proven)
                    or (page.status == "read" and _mrz_pending(page.text))
                )
            ]
            if on_first_pass is not None:
                partial_pages = list(pages) + [
                    InspectedPage(n, "unread", "unknown", "not_processed", "") for n in range(len(pages) + 1, count + 1)]
                partial = Inspection(partial_pages, count, source_format, [], normalized, allow_partial=True)
                partial._lock = reader.lock
                try:
                    on_first_pass(partial, provisional, [index + 1 for index in again])
                except Exception:  # an early start is a convenience; the full read goes on regardless
                    pass
            for index, page in zip(again, read_all(again)):
                if page.status != "read" and pages[index].status == "read":
                    continue   # the deeper look ran out of time or failed: what the quick look read stands
                pages[index] = page
        if extra_languages:
            verdicts = classify_pages([p.text if p.status == "read" else "" for p in pages])
            bilingual = [index for index, (page, verdict) in enumerate(zip(pages, verdicts))
                         if page.status == "read" and page.method == "tesseract"
                         and ("aadhaar" in verdict.also or verdict.document_type == "aadhaar")]
            if bilingual:
                def again_with_indic(index: int) -> InspectedPage:
                    return reader.reread(index, pages[index], extra_languages)

                if workers == 1 or len(bilingual) == 1:
                    updated = [again_with_indic(index) for index in bilingual]
                else:
                    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="crm-ocr") as pool:
                        updated = [future.result() for future in [pool.submit(again_with_indic, i) for i in bilingual]]
                for index, page in zip(bilingual, updated):
                    pages[index] = page
        for number in range(limit + 1, count + 1):
            pages.append(InspectedPage(
                number, "unread", "unknown", "not_processed", "",
                reason=f"This document has more than {max_pages} pages, which is too many to read."))
    classified = classify_pages([p.text if p.status == "read" else "" for p in pages])
    for page, verdict in zip(pages, classified):
        if page.status == "read":
            page.document_type = verdict.document_type
            page.also = list(verdict.also)
            page.inherited = verdict.inherited
            page.confidence = min(page.confidence, verdict.confidence)
            page.reason = verdict.reason
    unread = [p.page_number for p in pages if p.status == "unread"]
    unknown = [p.page_number for p in pages if p.status == "read" and p.document_type == "unknown"]
    inherited = [p.page_number for p in pages if p.status == "read" and p.inherited]
    if unread:
        warnings.append(f"Pages {_numbers(unread)} could not be read. Review them in the stored original.")
    if unknown:
        warnings.append(f"We could not tell what kind of pages {_numbers(unknown)} are. Check them in the saved original.")
    deferred_checks = [number for number, detail in reader.details.items() if detail.get("second_engine_deferred")]
    if deferred_checks:
        warnings.append(
            f"The additional OCR check was busy on pages {_numbers(sorted(deferred_checks))}. "
            "The available reading was kept; compare those pages with the original."
        )
    if inherited:
        warnings.append(
            f"Pages {_numbers(inherited)} have no identifying content and were assigned to the adjoining "
            "document (for example the back of a card). Check them."
        )
    native = sum(p.status == "read" and p.method == "native_text" for p in pages)
    ocr = sum(p.status == "read" and p.method != "native_text" for p in pages)
    blank = sum(p.status == "blank" for p in pages)
    photo = [p.page_number for p in pages if p.method == "photo_no_text"]
    completeness = {
        "pages_total": count, "pages_read": native + ocr, "pages_native": native, "pages_ocr": ocr,
        "pages_blank": blank, "pages_unread": len(unread),
        "unread": [{"page": p.page_number, "reason": p.reason} for p in pages if p.status == "unread"],
        "unread_detail": [{"page": p.page_number, "reason": p.reason,
                           "variants": reader.details.get(p.page_number, {}).get("variants", [])}
                          for p in pages if p.status == "unread"],
        "pages_retried": sorted(reader.retried),
        "chars": sum(len(p.text) for p in pages), "workers": workers,
        "seconds": round(time.monotonic() - started, 3),
        # Photo pages are counted inside ``pages_blank`` (they carry no text and never block a document).
        "pages_photo": len(photo), "photo": photo,
        "pages_detail": [{"page": n, **reader.details[n]} for n in sorted(reader.details)],
    }
    try:
        patterns = validators.scan_pages({p.page_number: p.text for p in pages if p.status == "read"})
    except Exception:  # a cross-check aid only; never a reason to lose a read
        patterns = None
    if patterns is not None:
        completeness["patterns"] = patterns.flags()
    # Counts and seconds only: never any page text.
    tag = READING_FILE.get()
    log.info("Reading%s: local check of %d page%s done in %.1fs (first look %.1fs)", f" [file {tag}]" if tag else "", count,
             "" if count == 1 else "s", time.monotonic() - started, first_look)
    log.debug("Reading%s: local check used %d page worker%s; %d read, %d blank, %d unread", f" [file {tag}]" if tag else "", workers,
              "" if workers == 1 else "s", native + ocr, blank, len(unread))
    # Every original page is accounted for exactly once: read, blank or unread.
    if len(pages) != count or [p.page_number for p in pages] != list(range(1, count + 1)) \
            or completeness["pages_read"] + blank + len(unread) != count:
        raise InspectionError("The page check lost track of a page. Please upload the document again.", retryable=True)
    result = Inspection(pages, len(pages), source_format, warnings, normalized, completeness=completeness,
                        patterns=patterns)
    _offer_to_capture(data, result)
    return result


# A caller that reads a file and later needs the same pages again (the mail/WhatsApp intake cuts the other documents out of an
# attachment by what each page says) opens `capture_inspections()`: every `inspect_document` finished inside it leaves a snapshot
# of its result, by the SHA-256 of the bytes it was given, so the second step reuses the reading instead of running OCR again. The
# snapshot lives only in the caller's memory for the run (it holds the page text, so it is never saved); the page threads started
# inside inherit the scope (it is a contextvar holding one dict).
_CAPTURE: contextvars.ContextVar["dict[str, Inspection] | None"] = contextvars.ContextVar("inspection_capture", default=None)
_CAPTURE_LIMIT = 8   # snapshots kept per scope: the scope of one job run holds a handful of attachments


@contextlib.contextmanager
def capture_inspections():
    """Collect a snapshot of every inspection finished inside the block: {sha256 of the file bytes: Inspection}. The first
    reading of a file is kept (a later one of the same bytes, under other limits, never replaces it)."""
    found: dict = {}
    token = _CAPTURE.set(found)
    try:
        yield found
    finally:
        _CAPTURE.reset(token)


def _offer_to_capture(data: bytes, inspection: Inspection) -> None:
    found = _CAPTURE.get()
    if found is None or len(found) >= _CAPTURE_LIMIT:
        return
    digest = hashlib.sha256(data).hexdigest()
    if digest not in found:
        # Own copies of the pages: later steps promote or demote pages of the live inspection (a page the document reader
        # identified), and the snapshot must stay what the local reading itself saw.
        found[digest] = dataclasses.replace(
            inspection, pages=[dataclasses.replace(page, also=list(page.also)) for page in inspection.pages],
            warnings=list(inspection.warnings), allow_partial=False)


def _numbers(values: list[int]) -> str:
    shown = ", ".join(str(value) for value in values[:20])
    return shown + (f" and {len(values) - 20} more" if len(values) > 20 else "")


def restore_inspection(
    data: bytes, report: dict, *, document_timeout: float = 600, allow_partial: bool = False,
) -> Inspection:
    """Restore a trusted checkpoint without repeating local OCR.

    The caller must verify source hash and inspection settings first. Reopening
    the original verifies physical page count; Word may need reconversion. A
    checkpoint with unread/unclassified pages is restored only for a caller that
    extracts the classified pages alone (``allow_partial``); those pages stay
    unselectable.
    """
    try:
        count = report["page_count"]
        entries = report["pages"]
        if (
            (report.get("complete") is not True and not allow_partial) or type(count) is not int or count < 1
            or not isinstance(entries, list) or len(entries) != count
        ):
            raise ValueError()
        statuses = {"read", "blank", "unread"} if allow_partial else {"read", "blank"}
        types = ({"resume", "passport", "aadhaar", "other", "unknown"} if allow_partial
                 else {"resume", "passport", "aadhaar", "other"})
        pages = []
        for number, entry in enumerate(entries, 1):
            also = entry.get("also", [])
            if (
                type(entry["page_number"]) is not int or entry["page_number"] != number
                or entry["status"] not in statuses
                or entry["document_type"] not in types
                or (entry["status"] == "blank" and entry["document_type"] != "other")
                or not isinstance(also, list) or any(kind not in {"resume", "passport", "aadhaar"} for kind in also)
                or (entry["status"] == "unread" and entry["document_type"] != "unknown")
            ):
                raise ValueError()
            pages.append(InspectedPage(
                number, entry["status"], entry["document_type"], entry["method"], "",
                confidence=entry.get("confidence", 0.0), reason=entry.get("reason", ""),
                also=list(also), inherited=bool(entry.get("inherited", False)),
            ))
    except (KeyError, TypeError, ValueError):
        raise InspectionError("The saved page check is incomplete. Please upload the document again.") from None
    normalized, source_format = _normalize(data, time.monotonic() + document_timeout)
    try:
        with fitz.open(stream=normalized, filetype="pdf") as source:
            if source.needs_pass or source.page_count != count or source_format != report["source_format"]:
                raise InspectionError("The saved check no longer matches the file. Please upload the document again.")
    except InspectionError:
        raise
    except Exception:
        raise InspectionError("We could not open the original file again.") from None
    return Inspection(pages, count, source_format, list(report.get("warnings", [])), normalized,
                      allow_partial=allow_partial)
