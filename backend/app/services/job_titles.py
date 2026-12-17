"""One fixed job title for every candidate, worked out from what the profile already holds.

Pure functions, no I/O: the database side (the save hook, the type-ahead options, the ``refresh-job-titles`` CLI) is in
``app.services.job_title_sync``. Migration 0072 keeps a frozen copy of these rules for its one-off backfill; change this
module freely, never that copy.

* ``CATALOGUE``: the canonical titles, trade by trade. Every variant collapses to one title: chef / head chef / sous chef /
  commis / CDP / tandoor chef are all "Chef" (a cook stays "Cook"); TIG / MIG / 6G / pipe welder are "Welder"; pipe,
  steel and mechanical fitter are "Fitter"; steel fixer and bar bender are "Steel Fixer"; electrician, wireman and
  electrical technician are "Electrician".
* ``canonical_title(text)``: any wording -> one catalogue title. The role noun decides ("Electrician Helper" is a Helper,
  "Welding Inspector" an Inspector, "Senior Pipe Welder (6G)" a Welder); seniority words and grades never matter. With
  ``fallback`` an unknown title that reads like one ("Pipe Insulator", "Ward Clerk") is kept in the person's own words, tidied;
  never a sentence, a date, a phone number, a person's greeting or a document word.
* Work history keeps the stated designation, including specialties that share a catalogue group.
* Email and WhatsApp intake uses dated work from the candidate's history and stored CVs, followed by explicit resume
  titles and verified preferences. A profile without that evidence stays available for review.
* Other profiles use the job preferred, work history, the job applied for and the resume headline. Resume text and skills
  can supply the title when those fields are empty.
* ``last_resort_title``: only when all of the above find nothing, the trade the whole resume mentions most, then the job applied
  for, the orders applied to and the job preferred. The save hook and the refresh store it; ``derive_title`` (and
  migration 0072's frozen copy) report the strict rules unless asked for it.
* ``clean_typed_title``: a title a person typed. Their wording is kept; only the spacing is tidied, the catalogue's (or an
  existing title's) spelling is used when it is the same title ignoring case, and all-lower or all-upper text is Title Cased.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from datetime import date
from typing import Any, Iterable

MAX_LENGTH = 120
MAX_HISTORY_ROWS = 100
MAX_ADDITIONAL_DOCUMENTS = 50
RESUME_CHARS = 8000
RESUME_PAGES = 16
MANUAL = "manual"
# Where a title came from (``crm_candidates.job_title_source``; the CHECK constraint lists the same values).
SOURCES = (MANUAL, "preferred", "experience", "resume", "email", "whatsapp", "skills")
# field_sources key of the job preferred ("manual" = typed by a person, "extracted" = filled from a document).
PREFERENCE_KEY = "screening.jobPreference"

# --------------------------------------------------------------------------------------------------------- the catalogue
#
# (title, patterns). Patterns are regular expressions over normalised text (lower case, accents removed, every other
# character a single space). Within a phrase the role noun decides: the match that ENDS last wins, then the longer match,
# then the earlier entry here (so specific entries come before the generic ones they contain: "Civil Engineer" before
# "Engineer", "HVAC Technician" before "Technician").
CATALOGUE: tuple[tuple[str, tuple[str, ...]], ...] = (
    # Construction and industrial trades
    ("Welder", (r"welders?", r"welding(?: (?:technician|technicians|operator|operators|worker|workers|specialist|man))?", r"tig", r"mig", r"smaw", r"gtaw", r"fcaw")),
    ("Fabricator", (r"fabricators?", r"fabrication(?: (?:worker|workers|technician|man))?")),
    ("Steel Fixer", (r"steel fix(?:er|ers|ing)", r"bar bend(?:er|ers|ing)", r"rebar(?: (?:fixer|fixers|worker|workers|bender|benders))?",
                     r"reinforcement (?:fixer|fixers|worker|workers)")),
    ("Fitter", (r"(?:pipe ?)?fitters?", r"pipe fitting", r"millwrights?")),
    ("Scaffolder", (r"scaffolders?", r"scaffolding(?: (?:erector|erectors|worker|workers|fitter|fitters))?", r"scaffold (?:erector|erectors|fixer|fixers|worker|workers)")),
    ("Rigger", (r"riggers?", r"rigging")),
    ("Carpenter", (r"carpenters?", r"carpentry", r"joiners?", r"joinery", r"shuttering(?: carpenters?)?", r"form ?work(?: carpenters?)?")),
    ("Mason", (r"masons?", r"masonry", r"brick ?layers?", r"block ?(?:layers?|work)", r"tilers?", r"tile (?:fixer|fixers|mason|masons|setter|setters|layer|layers)",
               r"plasterers?", r"marble (?:fixer|fixers|mason|masons)")),
    ("Painter", (r"painters?", r"painting")),
    ("Insulator", (r"insulators?", r"insulation (?:worker|workers|technician|technicians|fitter|fitters)")),
    ("Electrician", (r"electricians?", r"wire ?m[ae]n", r"line ?m[ae]n", r"cable (?:jointer|jointers|puller|pullers)",
                     r"electrical (?:technician|technicians|fitter|fitters|wireman|wiremen|worker|workers|maintenance|installer|installers|mechanic|mechanics)")),
    ("Plumber", (r"plumbers?", r"plumbing(?: (?:technician|technicians|worker|workers|man))?")),
    ("HVAC Technician", (r"hvac(?: (?:technician|technicians|mechanic|mechanics|fitter|fitters|installer|installers|man))?", r"refrigeration",
                         r"(?:ac|a c|air condition(?:ing|er)?|chiller|duct) (?:technician|technicians|mechanic|mechanics|fitter|fitters|installer|installers|man)")),
    ("Mechanic", (r"mechanics?", r"(?:auto|automobile|diesel|motor|vehicle|car|bike|heavy equipment|heavy vehicle) technicians?")),
    ("Machinist", (r"machinists?", r"cnc(?: (?:operator|operators|machinist|machinists|programmer|programmers|technician|technicians))?", r"lathe (?:operator|operators|machinist|machinists)")),
    ("Equipment Operator", (r"(?:crane|tower crane|mobile crane|forklift|fork lift|excavator|jcb|bulldozer|dozer|loader|wheel loader|backhoe|grader|roller|bobcat|"
                            r"shovel|telehandler|manlift|boom lift|heavy equipment|equipment|plant|machine) operators?",)),
    ("Delivery Rider", (r"delivery (?:boy|boys|rider|riders|man|men|driver|drivers|executive|executives|staff)", r"(?:bike|motor ?bike|motorcycle) riders?")),
    ("Driver", (r"drivers?(?! licen[cs]e)", r"chauffeurs?")),
    ("Foreman", (r"fore ?m[ae]n", r"charge ?hands?")),
    ("Supervisor", (r"supervisors?", r"site incharge")),
    ("Safety Officer", (r"(?:safety|hse|hsse|ehs|fire safety) (?:officer|officers|supervisor|supervisors|inspector|inspectors|steward|stewards|coordinator|coordinators|"
                        r"engineer|engineers|manager|managers|assistant|assistants|advisor|advisors|incharge)", r"fire ?watch(?:m[ae]n)?")),
    ("Inspector", (r"inspectors?",)),
    ("Quantity Surveyor", (r"quantity surveyors?",)),
    ("Surveyor", (r"surveyors?",)),
    ("Draftsman", (r"draft(?:s|ing)?m[ae]n", r"draughts?m[ae]n", r"(?:auto ?)?cad (?:operator|operators|technician|technicians|designer|designers|draftsman|draughtsman)")),
    ("Civil Engineer", (r"civil (?:site |project |structural |design |planning )?engineers?",)),
    ("Mechanical Engineer", (r"mechanical (?:site |project |maintenance |design )?engineers?",)),
    ("Electrical Engineer", (r"electrical (?:site |project |maintenance |design )?engineers?", r"eletrical engineers?")),
    ("Software Developer", (r"software (?:developer|developers|engineer|engineers|programmer|programmers|tester|testers|test engineer|test engineers)",
                            r"(?:web|java|python|php|dot ?net|android|ios|front ?end|back ?end|full ?stack|mobile|app|sql) (?:developer|developers|programmer|programmers)",
                            r"programmers?", r"developers?", r"coders?")),
    ("IT Support", (r"(?:it|computer|desktop|technical|system|systems) support(?: (?:engineer|engineers|technician|technicians|executive|executives|staff|officer|officers))?",
                    r"(?:system|systems|network) administrators?", r"network (?:engineer|engineers|technician|technicians)",
                    r"it (?:technician|technicians|assistant|assistants|executive|executives|officer|officers|engineer|engineers)")),
    ("Engineer", (r"engineers?", r"engineering")),
    ("Lab Technician", (r"(?:lab|laboratory|medical lab|medical laboratory|pathology) (?:technician|technicians|technologist|technologists|assistant|assistants)", r"lab tech")),
    ("Technician", (r"technicians?",)),
    ("Labourer", (r"labou?rers?", r"labou?rs?(?! (?:card|contract|law|laws|department|ministry|office|court|permit|camp|supply|accommodation|license|licence))",
                  r"general (?:worker|workers|helper|helpers)", r"construction workers?", r"unskilled(?: workers?)?", r"manual workers?")),
    ("Helper", (r"helpers?", r"khalasi")),
    # Hospitality, health and home
    ("Chef", (r"chefs?", r"sous", r"commis(?: (?:chef|chefs|cook|cooks|i|ii|iii|1|2|3))?", r"cdp", r"chef de partie", r"demi chef(?: de partie)?",
              r"tandoor(?:i)?(?: (?:chef|chefs|cook|cooks|man|specialist|specialists))?")),
    ("Cook", (r"cooks?", r"cooking")),
    ("Baker", (r"bakers?", r"bakery (?:worker|workers|staff|man|assistant)", r"confectioners?")),
    ("Butcher", (r"butchers?", r"meat cutters?")),
    ("Barista", (r"baristas?",)),
    ("Bartender", (r"bar ?tenders?", r"barm[ae]n")),
    ("Waiter", (r"waiters?", r"waitress(?:es)?", r"waiting staff", r"stewards?", r"stewardess(?:es)?",
                r"(?:fnb|restaurant|banquet|room service) (?:attendant|attendants|server|servers|steward|stewards|service|captain|captains)")),
    ("Cleaner", (r"cleaners?", r"cleaning (?:staff|worker|workers|crew|attendant|attendants|boy|boys|lady|man)", r"janitors?", r"janitorial (?:staff|worker|workers)",
                 r"house ?keeping(?: (?:staff|attendant|attendants|boy|boys|worker|workers|man))?", r"house ?keepers?", r"room (?:attendant|attendants|boy|boys)",
                 r"sweepers?", r"kitchen stewards?", r"dish ?washers?", r"pot washers?", r"utility (?:worker|workers|man)")),
    ("Housemaid", (r"house ?maids?", r"maids?", r"domestic (?:worker|workers|helper|helpers|help|staff)", r"nann(?:y|ies)", r"baby ?sitters?")),
    ("Caregiver", (r"care ?givers?", r"care ?takers?", r"patient (?:care|attendant|attendants)", r"ward (?:boy|boys|attendant|attendants)",
                   r"nursing (?:aide|aides|assistant|assistants|attendant|attendants)", r"home ?care (?:worker|workers|assistant|assistants)")),
    ("Nurse", (r"nurses?", r"nursing(?: (?:staff|officer|officers|superintendent))?", r"gnm", r"anm", r"b ?sc nursing", r"midwi(?:fe|ves)")),
    ("Doctor", (r"doctors?", r"physicians?", r"mbbs", r"medical officers?", r"surgeons?", r"dentists?", r"general practitioners?")),
    ("Pharmacist", (r"pharmacists?", r"pharmacy (?:assistant|assistants|technician|technicians)", r"chemists?")),
    ("Physiotherapist", (r"physio ?therapists?", r"physios?")),
    ("Barber", (r"barbers?", r"hair ?dressers?", r"hair (?:stylist|stylists|cutter|cutters)", r"salon (?:staff|worker|workers|man)")),
    ("Beautician", (r"beauticians?", r"beauty (?:therapist|therapists|specialist|specialists|advisor|advisors|consultant|consultants)", r"make ?up artists?",
                    r"nail (?:technician|technicians|artist|artists)", r"spa therapists?", r"massage therapists?")),
    ("Tailor", (r"tailors?", r"tailoring", r"sewing (?:machine )?operators?", r"seamstress(?:es)?", r"stitchers?", r"stitching")),
    ("Gardener", (r"gardeners?", r"gardening", r"landscap(?:er|ers|ing)(?: (?:worker|workers|labou?rers?))?", r"horticulturists?")),
    ("Farm Worker", (r"farm (?:worker|workers|labou?rer|labou?rers|hand|hands)", r"agricultur(?:e|al) (?:worker|workers|labou?rer|labou?rers)", r"farmers?",
                     r"shepherds?", r"(?:poultry|dairy|camel|cattle) (?:worker|workers|farm worker|farm workers|boy|boys|man)")),
    ("Packer", (r"packers?", r"packing (?:staff|worker|workers|man|operator|operators)", r"packaging (?:staff|worker|workers|operator|operators)")),
    # Office and commerce
    ("Accountant", (r"accountants?", r"accounts? (?:assistant|assistants|executive|executives|officer|officers|clerk|clerks|manager|managers|head|staff)",
                    r"accounting (?:assistant|assistants|clerk|clerks|staff)", r"book ?keepers?", r"auditors?")),
    ("Cashier", (r"cashiers?", r"cash (?:clerk|clerks|officer|officers)")),
    ("Sales Executive", (r"sales ?m[ae]n", r"sales ?(?:person|persons|people|executive|executives|representative|representatives|rep|reps|associate|associates|officer|officers|"
                         r"assistant|assistants|staff|girl|girls|boy|boys|consultant|consultants|coordinator|coordinators|engineer|engineers|manager|managers)",
                         r"marketing (?:executive|executives|officer|officers|assistant|assistants|manager|managers)",
                         r"business development (?:executive|executives|officer|officers|manager|managers)", r"counter sales")),
    ("Receptionist", (r"receptionists?", r"front (?:office|desk)(?: (?:executive|executives|assistant|assistants|officer|officers|staff|agent|agents|associate|associates|manager))?",
                      r"reception (?:staff|executive|executives|assistant|assistants)", r"guest relations? (?:executive|executives|officer|officers|agent|agents)")),
    ("Customer Service Executive", (r"tele ?callers?", r"call (?:center|centre) (?:executive|executives|agent|agents|staff)",
                                    r"customer (?:service|services|care|support|relations?) (?:executive|executives|representative|representatives|agent|agents|officer|officers|"
                                    r"associate|associates|assistant|assistants|staff)")),
    ("Office Assistant", (r"office (?:assistant|assistants|boy|boys|helper|helpers|staff|attendant|attendants|clerk|clerks|administrator|administrators|executive|executives|coordinator|coordinators)",
                          r"clerks?", r"peons?", r"tea boys?", r"data entry(?: (?:operator|operators|clerk|clerks|executive|executives))?", r"computer operators?",
                          r"(?:admin|administrative|administration) (?:assistant|assistants|executive|executives|officer|officers|staff|clerk|clerks|coordinator|coordinators)",
                          r"typists?", r"secretar(?:y|ies)")),
    ("Storekeeper", (r"store ?keepers?", r"store ?keeping", r"store ?m[ae]n", r"stores? (?:assistant|assistants|clerk|clerks|incharge|keeper|keepers|officer|officers|supervisor|supervisors)",
                     r"warehouse ?(?:keeper|keepers|assistant|assistants|m[ae]n|worker|workers|staff|associate|associates|clerk|clerks)")),
    ("Security Guard", (r"security (?:guard|guards|officer|officers|supervisor|supervisors|staff|man|men|personnel|incharge)", r"guards?", r"watch ?m[ae]n", r"bouncers?")),
    ("Teacher", (r"teachers?", r"tutors?", r"lecturers?", r"professors?", r"teaching (?:staff|faculty)")),
    ("Manager", (r"managers?",)),
    ("Operator", (r"operators?",)),
)

# Titles that say too little on their own to be read out of free text (a chat line, a whole resume): "the manager",
# "an engineer", "worked as helper". They still count when a field holds them as the title.
GENERIC = frozenset({"Engineer", "Technician", "Operator", "Supervisor", "Foreman", "Manager", "Helper", "Labourer", "Inspector"})

# Prior automatic titles that can become more specific on email/WhatsApp intake. Used by the bounded repair.
INTAKE_SPECIALTY_REPAIR_TITLES = frozenset({
    "Engineer", "Civil Engineer", "Mechanical Engineer", "Electrical Engineer", "Equipment Operator", "Machinist", "Operator",
})
# In unlabelled CV text only recognise exact, known role lines. Structured/labelled fields can name new specialties.
_CV_SPECIALTIES = {s.lower(): s for s in ("Design Engineer", "Planning Engineer", "Electrical Design Engineer",
                                          "Mechanical Design Engineer", "Civil Design Engineer", "Crane Operator")}
_OCR_ROLE_WORDS = {"eletrical": "electrical", "desgin": "design", "deisgn": "design", "desing": "design",
                   "enginer": "engineer", "enginner": "engineer", "engneer": "engineer", "engnieer": "engineer"}
_INTAKE_NOUN = re.compile(r"\b(?:engineer|operator|enginer|enginner|engneer|engnieer)s?\b", re.I)
_INTAKE_ACRONYMS = frozenset({"bim", "dcs", "cam", "epc", "vlsi", "rf", "qa/qc", "qc/qa"})

TITLES: tuple[str, ...] = tuple(title for title, _patterns in CATALOGUE)
_RULES = tuple((title, re.compile(r"\b(?:" + "|".join(patterns) + r")\b")) for title, patterns in CATALOGUE)
_BY_KEY = {title.casefold(): title for title in TITLES}
# The trades a resume names, counted in ONE pass over its text (a pattern per title would scan it 57 times). Generic titles
# are left out; where two patterns match at the same place the earlier catalogue entry counts.
_TRADES = re.compile(r"\b(?:" + "|".join(f"(?P<t{index}>{'|'.join(patterns)})" for index, (title, patterns) in enumerate(CATALOGUE)
                                          if title not in GENERIC) + r")\b")
_TRADE_OF = {f"t{index}": title for index, (title, _patterns) in enumerate(CATALOGUE) if title not in GENERIC}

# Abbreviations written several ways, joined before a phrase is split into parts.
_JOINED = (
    (re.compile(r"\bf\s*(?:&|and|n)\s*b\b"), "fnb"),
    (re.compile(r"\bfood\s*(?:&|and)\s*beverages?\b"), "fnb"),
    (re.compile(r"\ba\s*/\s*c\b"), "ac"),
    (re.compile(r"\bh\s*/\s*keeping\b"), "housekeeping"),
    (re.compile(r"\bin\s*-?\s*charge\b"), "incharge"),
)
# A phrase is read part by part: "Welder cum Fabricator", "Fitter / Welder", "Driver (Heavy)", "Welder - 6G", "Electrician
# at ABC", "Application for the post of Welder". The first part that names a title wins.
_SPLIT = re.compile(r"\s*(?:[/\\,;|+&()\[\]{}:]|\s[-–—]+\s|[–—]|\b(?:cum|and|or|with|at|in|for|from|to)\b)\s*")
_ACRONYM = re.compile(r"\b((?:[a-z]\.){2,}[a-z]?\.?|(?:[a-z]\.)(?=[a-z]\b)[a-z])", re.I)
_SENIORITY = frozenset({"senior", "sr", "snr", "junior", "jr", "jnr", "trainee", "apprentice", "chief", "head", "lead", "principal",
                        "experienced", "skilled", "semiskilled", "certified", "qualified", "expert", "professional", "asst", "dy", "deputy"})
_GRADE = re.compile(r"\b(?:grade|class|level|category|cat|gr)\s*[a-z0-9]{1,3}\b|\b[1-6]\s*g\b|\b(?:ii|iii|iv)\b", re.I)
# Words that are never part of a job title: document words, greetings, places, filler. A fallback containing one is refused.
_JUNK = frozenset({
    "resume", "resumes", "cv", "cvs", "curriculum", "vitae", "vita", "biodata", "bio", "profile", "application", "applicant", "apply", "applied",
    "applying", "candidate", "name", "mr", "mrs", "ms", "miss", "dear", "sir", "madam", "mam", "hi", "hello", "hai", "hey", "please", "pls", "plz",
    "thanks", "thank", "regards", "job", "jobs", "post", "position", "vacancy", "vacancies", "opening", "career", "objective", "summary",
    "experience", "fresher", "details", "personal", "document", "documents", "file", "scan", "scanned", "image", "img", "photo", "pdf", "doc",
    "docx", "jpg", "jpeg", "png", "page", "copy", "card", "passport", "aadhaar", "aadhar", "visa", "certificate", "licence", "license", "offer",
    "letter", "signed", "medical", "police", "clearance", "ticket", "receipt", "india", "indian", "saudi", "arabia", "uae", "dubai", "qatar",
    "kuwait", "oman", "bahrain", "gulf", "abroad", "overseas", "kerala", "tamil", "nadu", "chennai", "mumbai", "delhi", "years", "year",
    "months", "month", "na", "nil", "none", "null", "nan", "not", "applicable", "unknown", "other", "others", "various", "any", "yes", "no",
    "new", "test", "sample", "attached", "attachment", "find", "kindly", "urgent", "good", "morning", "evening", "am", "is", "my", "me",
    "i", "we", "you", "your", "this", "that", "here", "there", "looking", "want", "need", "send", "sent", "received", "whatsapp", "email",
    "mail", "phone", "mobile", "contact", "address", "date", "dob", "age", "male", "female", "married", "single", "nationality",
    "staff", "employee", "employees", "work", "works", "worker", "workers", "company", "ltd", "pvt", "limited", "private", "llc", "co",
    "group", "industries", "services", "trading", "contracting", "est", "establishment", "enterprises", "solutions", "technologies",
})
_SMALL = frozenset({"of", "and", "the", "in", "for", "to", "at", "on", "a", "an", "de"})
_KEEP_UPPER = frozenset({"qa", "qc", "hr", "it", "ac", "hvac", "cnc", "hse", "mep", "cad", "elv", "bms", "gm", "pro", "cctv", "mis", "ndt", "tig",
                         "mig", "htv", "lmv", "ltv", "hmv", "jcb", "cdp", "pa", "pr", "vp", "ceo", "cfo", "coo", "ehs", "hsse", "ups", "plc", "scada", "bpo"})


# ------------------------------------------------------------------------------------------------------------- reading text

def _text(value: Any, limit: int = 2000) -> str:
    """A plain string from any JSON value (anything that is not text is no text)."""
    if isinstance(value, bool) or value is None:
        return ""
    if isinstance(value, (int, float)):
        return ""
    if not isinstance(value, str):
        return ""
    return " ".join(value.replace("\x00", " ").split())[:limit]


def _strings(value: Any, limit: int = 50) -> list[str]:
    """The non-empty strings of a JSON list (or a lone string)."""
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, (list, tuple)):
        return []
    return [text for text in (_text(item, 300) for item in value[:limit]) if text]


def _ascii(text: str) -> str:
    return unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")


def _normal(text: str) -> str:
    """Lower case, accents removed, every run of other characters one space."""
    return " ".join(re.sub(r"[^a-z0-9]+", " ", text.lower()).split())


def _parts(text: str) -> list[tuple[str, str]]:
    """(original wording, normalised) of each part of a phrase, in reading order."""
    text = _ascii(text)
    text = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", text)                   # camelCase file names: "ElectricianCV" -> "Electrician CV"
    text = _ACRONYM.sub(lambda match: match.group(0).replace(".", ""), text)   # "C.D.P." -> "CDP", "A.C" -> "AC"
    lowered = text.lower()
    for pattern, replacement in _JOINED:
        lowered = pattern.sub(replacement, lowered)
    if lowered != text.lower():
        text = lowered                                                          # an abbreviation was joined: the original case is not kept
    out = []
    for original in _SPLIT.split(text):
        normal = _normal(original)
        if normal:
            out.append((original.strip(), normal))
    return out


def _best(normal: str, *, generic: bool = True) -> str | None:
    """The catalogue title a normalised phrase names: the match ending last, then the longest, then the earlier entry."""
    best: tuple[tuple[int, int, int], str] | None = None
    for order, (title, pattern) in enumerate(_RULES):
        if not generic and title in GENERIC:
            continue
        for match in pattern.finditer(normal):
            key = (match.end(), match.end() - match.start(), -order)
            if best is None or key > best[0]:
                best = (key, title)
    return best[1] if best else None


def catalogue_title(text: Any, *, generic: bool = True) -> str | None:
    """The catalogue title a phrase names (no fallback), or None."""
    raw = _text(text)
    if not raw:
        return None
    for _original, normal in _parts(raw):
        found = _best(normal, generic=generic)
        if found:
            return found
    return None


def _title_case(words: list[str], *, acronyms: bool = True, uppercase: frozenset = _KEEP_UPPER) -> str:
    """Each word capitalised; known abbreviations ("HVAC", "QA") in capitals, and with ``acronyms`` any other short word
    written in capitals inside mixed-case text ("HR Executive") kept as written."""
    out = []
    for index, word in enumerate(words):
        lowered = word.lower()
        if lowered in uppercase:
            out.append(word.upper())
        elif acronyms and word.isupper() and 2 <= len(word) <= 4 and lowered not in _SMALL:
            out.append(word)
        elif index and lowered in _SMALL:
            out.append(lowered)
        else:
            out.append(lowered[:1].upper() + lowered[1:])
    return " ".join(out)


def plausible_title(text: Any) -> str | None:
    """An unknown title in the person's own words, tidied ("pipe insulator" -> "Pipe Insulator"), or None when the text does
    not read like a job title: more than four words, any digit, an e-mail / web address, or a document / greeting word."""
    raw = _text(text, 200)
    if not raw or "@" in raw or re.search(r"https?:|www\.", raw, re.I):
        return None
    raw = _GRADE.sub(" ", _ascii(raw))
    if re.search(r"\d", raw):
        return None
    words = re.sub(r"[^A-Za-z' ]+", " ", raw).replace("'", "").split()
    while words and words[0].lower() in _SENIORITY:
        words = words[1:]
    while words and words[-1].lower() in _SMALL:
        words = words[:-1]
    if not 1 <= len(words) <= 4 or sum(len(word) for word in words) > 40:
        return None
    lowered = [word.lower() for word in words]
    if any(word in _JUNK or word in _SENIORITY for word in lowered) or not any(len(word) >= 3 for word in lowered):
        return None
    if all(word in _SMALL for word in lowered) or len(set(lowered)) == 1 and len(lowered) > 1:
        return None
    return _title_case(words, acronyms=not raw.isupper())


_NON_QUALIFIERS = (_JUNK - {"test", "medical", "mobile"}) | _SMALL | {
    "duties", "duty", "responsible", "assisted", "assisting", "assist", "worked", "working", "employed", "reported",
    "reporting", "seeking", "hiring", "required", "wanted", "supporting", "managed", "supervised",
    "reports", "performed", "performing", "coordinated", "also", "as", "by", "with", "was", "who", "our", "their",
    "inc", "incorporated", "corp", "corporation", "llp", "pllc", "company", "employer", "department", "team",
}


def _intake_occupation(raw: str) -> str | None:
    """A complete Engineer/Operator designation. Reject non-role clauses before looking up catalogue aliases."""
    # A cell may append an employer, country or grade after the role. Only the leading phrase supplies evidence.
    phrase = re.split(r"\s+at\s+|[|,(–—]|\s+[-/]\s+", raw, maxsplit=1, flags=re.I)[0].strip().rstrip(".;:")
    if not _INTAKE_NOUN.search(phrase):
        return _role_phrase(phrase) if phrase != raw else None
    phrase = _ACRONYM.sub(lambda m: m[0].replace(".", ""), _ascii(phrase)).strip()
    phrase = re.sub(r"^(sr|jr)\.\s*", r"\1 ", phrase, flags=re.I)
    if not re.fullmatch(r"(?:[A-Za-z]+|QA/QC|QC/QA)(?:[ -]+(?:[A-Za-z]+|QA/QC|QC/QA))*", phrase, re.I):
        return None
    words = re.split(r"[ -]+", phrase)
    while words and words[0].lower() in _SENIORITY:
        words.pop(0)
    if not 1 <= len(words) <= 5 or sum(map(len, words)) > 55:
        return None
    words[-1] = words[-1].lower().removesuffix("s")
    words = [_OCR_ROLE_WORDS.get(word.lower(), word) for word in words]
    if words[-1] not in ("engineer", "operator") or any(
        word.lower() in _NON_QUALIFIERS or len(word) < 2 or _INTAKE_NOUN.fullmatch(word) for word in words[:-1]
    ):
        return None
    normal = " ".join(words).lower()
    group = _best(_normal(normal))
    if group not in INTAKE_SPECIALTY_REPAIR_TITLES:
        return group  # Software Engineer, Sewing Machine Operator and other established trade aliases.
    if normal == "fork lift operator":
        return "Forklift Operator"
    if normal == "dozer operator":
        return "Bulldozer Operator"
    return _title_case(words, acronyms=not phrase.isupper(), uppercase=_KEEP_UPPER | _INTAKE_ACRONYMS)


def canonical_title(text: Any, *, fallback: bool = True, intake: bool = False) -> str | None:
    """One title for any wording: the catalogue title the phrase names, else (``fallback``) the first part's own words when
    they read like a job title, else None."""
    raw = _text(text)
    if not raw:
        return None
    if intake and _INTAKE_NOUN.search(raw):
        return _intake_occupation(raw)
    parts = _parts(raw)
    for _original, normal in parts:
        found = _best(normal)
        if found:
            return found
    if fallback and parts:
        return plausible_title(parts[0][0])
    return None


# -------------------------------------------------------------------------------------------------- the most recent job

_MONTH_NUMBER = {name: number for number, name in enumerate(("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"), start=1)}
_DATE = re.compile(
    r"""
    (?P<present>\b(?:present|currently|current|till\s+(?:date|now|today)|to\s+date|until\s+now|now|ongoing|today)\b)
  | (?P<dmy>\b(?P<d1>\d{1,2})[/.\-](?P<m1>\d{1,2})[/.\-](?P<y1>\d{4})\b)
  | (?P<ymd>\b(?P<y2>\d{4})[/.\-](?P<m2>\d{1,2})[/.\-](?P<d2>\d{1,2})\b)
  | (?P<my>\b(?P<m3>\d{1,2})[/.\-](?P<y3>\d{4})\b)
  | (?P<ym>\b(?P<y4>\d{4})[/.\-](?P<m4>\d{1,2})\b)
  | (?P<mon>\b(?P<mn>january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\b\.?\s*(?:,\s*)?(?:(?P<y5>\d{4})\b|['’]\s*(?P<y6>\d{2})\b))
  | (?P<y>\b(?P<y7>(?:19|20)\d{2})\b)
    """,
    re.I | re.X,
)
_ONGOING = re.compile(r"\b(?:since|onwards?)\b", re.I)
_PRESENT = "present"
_TITLE_KEYS = ("designation", "title", "position", "role", "job_title", "jobTitle")
_START_KEYS = ("start", "start_date", "startDate", "from")
_END_KEYS = ("end", "end_date", "endDate", "to")
_PERIOD_KEYS = ("period", "dates", "date_range", "tenure", "duration", "years")


def _dates(text: str, today: date) -> list:
    """The dates in a text, in reading order: "present" or (year, month or None). Impossible dates are left out."""
    found: list = []
    for match in _DATE.finditer(text[:300]):
        if match.group("present"):
            found.append(_PRESENT)
            continue
        if match.group("dmy"):
            day, month, year = int(match.group("d1")), int(match.group("m1")), int(match.group("y1"))
            valid = 1 <= day <= 31 and 1 <= month <= 12
        elif match.group("ymd"):
            year, month, day = int(match.group("y2")), int(match.group("m2")), int(match.group("d2"))
            valid = 1 <= day <= 31 and 1 <= month <= 12
        elif match.group("my"):
            month, year = int(match.group("m3")), int(match.group("y3"))
            valid = 1 <= month <= 12
        elif match.group("ym"):
            year, month = int(match.group("y4")), int(match.group("m4"))
            valid = 1 <= month <= 12
        elif match.group("mon"):
            month = _MONTH_NUMBER[match.group("mn").lower()[:3]]
            year = int(match.group("y5")) if match.group("y5") else 2000 + int(match.group("y6"))
            valid = True
        else:
            year, month, valid = int(match.group("y7")), None, True
        if valid and 1950 <= year <= today.year + 1:
            found.append((year, month))
    return found


def _first(entry: dict, keys: tuple[str, ...]) -> str:
    for key in keys:
        text = _text(entry.get(key), 300)
        if text:
            return text
    return ""


def job_dates(entry: Any, today: date) -> tuple[int, int] | None:
    """(end, start) of one job as month numbers (year * 12 + month - 1), for ranking by recency; None when it has no date.

    "Present", "current", "till date", "now", "ongoing" (or "since 2019") end today. A job with only a start is known to have
    run at least until then, so its start is its end; a job with only an end ranks before any job that ended earlier."""
    if not isinstance(entry, dict):
        return None
    start = end = None
    start_text, end_text = _first(entry, _START_KEYS), _first(entry, _END_KEYS)
    if start_text:
        found = _dates(start_text, today)
        if found:
            start = found[0]
            if len(found) >= 2 and not end_text:
                end = found[-1]                       # the whole range was written in the start field
    if end_text:
        found = _dates(end_text, today)
        if found:
            end = found[0]
    if start is None and end is None:
        for key in _PERIOD_KEYS:
            text = _text(entry.get(key), 300)
            found = _dates(text, today) if text else []
            if not found:
                continue
            if len(found) >= 2:
                start, end = found[0], found[-1]
            elif found[0] == _PRESENT:
                end = _PRESENT
            elif _ONGOING.search(text):
                start, end = found[0], _PRESENT
            else:
                start = found[0]
            break
    if start is None and end is None:
        return None
    now = today.year * 12 + today.month - 1

    def month(value, last: bool) -> int:
        if value == _PRESENT:
            return now
        year, number = value
        return year * 12 + ((number or (12 if last else 1)) - 1)

    first = month(start, False) if start is not None else None
    final = month(end, True) if end is not None else first
    final = min(final, now)
    return final, first if first is not None else -1


def job_title_of(entry: Any) -> str:
    if isinstance(entry, str):
        return _text(entry, 300)
    if isinstance(entry, dict):
        return _first(entry, _TITLE_KEYS)
    return ""


def by_recency(entries: Any, today: date, *other_histories: Any, additional_resume_histories: Any = None) -> list:
    """The jobs, most recent first: dated jobs by latest end, a tie going to the later start (then the order written);
    undated jobs after every dated one. When no job has a readable date at all, the list keeps the order it was written in:
    a CV lists the latest job first."""
    rows = []
    for history in (entries, *other_histories):
        if isinstance(history, dict):
            history = [history]
        if isinstance(history, (list, tuple)):
            rows.extend(entry for entry in history[:MAX_HISTORY_ROWS] if isinstance(entry, (dict, str)))
    ranked = [(job_dates(entry, today), entry) for entry in rows]
    # A later upload can describe an older job. Only a readable role date adds evidence from another CV.
    if isinstance(additional_resume_histories, list):
        for history in additional_resume_histories[-MAX_ADDITIONAL_DOCUMENTS:]:
            if isinstance(history, list):
                for entry in history[:MAX_HISTORY_ROWS]:
                    when = job_dates(entry, today)
                    if when is not None:
                        ranked.append((when, entry))
    ranked.sort(key=lambda item: item[0] or (-1, -1), reverse=True)
    return [entry for _when, entry in ranked]


_WORK_TITLE_NOISE = (_NON_QUALIFIERS - _SMALL - {"staff", "worker", "workers"}) | {"discussed"}
_WORK_TITLE_SUFFIX = re.compile(r"\s+(?:at|with|[-\u2013\u2014])\s+|[|,;]|\s+/\s+", re.I)


def _work_designation(value: Any) -> str | None:
    """Clean an explicit work designation while retaining its qualifiers and grade."""
    raw = _text(value, 300)
    phrase = _WORK_TITLE_SUFFIX.split(raw, maxsplit=1)[0].strip().rstrip(".:(").rstrip()
    if not phrase or len(phrase) > MAX_LENGTH or not re.fullmatch(r"[\w][\w ./&()'\u2019-]*", phrase):
        return None
    words = _normal(_ascii(phrase)).split()
    if (len(words) > 10 or any(word in _WORK_TITLE_NOISE for word in words)
            or not any(len(word) >= 3 and word.isalpha() and word not in _SENIORITY for word in words)):
        return None
    if _INTAKE_NOUN.search(phrase):
        phrase = re.sub(r"[A-Za-z]+", lambda match: _OCR_ROLE_WORDS.get(match[0].lower(), match[0]), phrase)
    title = _title_case(phrase.split(), acronyms=not phrase.isupper(), uppercase=_KEEP_UPPER | _INTAKE_ACRONYMS)
    return re.sub(r"\b(?:[1-6]g|ii|iii|iv)\b", lambda match: match[0].upper(), title, flags=re.I)


def refines_title(broad: str, specific: str) -> bool:
    broad_words = set(_normal(_ascii(broad)).split())
    specific_words = set(_normal(_ascii(specific)).split())
    group = catalogue_title(specific)
    return (specific.casefold().endswith(" " + broad.casefold())
            or bool(group and broad.casefold() == group.casefold() and broad_words != specific_words)
            or broad_words < specific_words and catalogue_title(broad) == group)


def _entry_title(entry: Any) -> str | None:
    if not isinstance(entry, dict):
        return _work_designation(entry)
    # OCR can supply a broad role and a more specific designation for the same job.
    title = None
    for key in _TITLE_KEYS:
        alternate = _work_designation(entry.get(key))
        if alternate and (title is None or refines_title(title, alternate)):
            title = alternate
    return title


def most_recent_title(entries: Any, today: date, *other_histories: Any, additional_resume_histories: Any = None,
                      dated_only: bool = False, intake: bool = False) -> str | None:
    """The title of the most recent job that gives one (the next most recent when the latest names nothing usable)."""
    best = best_dates = best_employer = None
    for entry in by_recency(entries, today, *other_histories, additional_resume_histories=additional_resume_histories):
        dates = job_dates(entry, today)
        if (dated_only and dates is None) or (best and dates != best_dates):
            break
        title = _entry_title(entry)
        if not title:
            continue
        if not intake or dates is None:
            return title
        employer = _first(entry, ("company", "employer", "organization", "organisation", "company_name")).casefold()
        if best is None:
            best, best_dates, best_employer = title, dates, employer
        elif refines_title(best, title):
            # Without both employer names, only reconcile a full shared period, not an isolated start or end.
            same_employment = best_employer == employer if best_employer and employer else 0 <= dates[1] < dates[0]
            if same_employment:
                best, best_employer = title, employer or best_employer
    return best


# ------------------------------------------------------------------------------------------------------------ the evidence

@dataclass
class Evidence:
    """What a candidate's profile holds that can name a job. Every field takes whatever JSON is stored (any shape)."""
    designations: Any = None          # crm_candidates.designations (the job preferred)
    preference_mark: Any = None       # field_sources["screening.jobPreference"]: "manual" (typed) / "extracted" (from a document) / None
    work_history: Any = None          # crm_candidates.work_history rows ({company, designation, country, period})
    resume_experience: Any = None     # ocr_data.resume.experience ({title, start, end, ...})
    job_applied: Any = None           # source_claims.jobApplied
    headline: Any = None              # ocr_data.resume.designation (the resume's own title)
    channel: Any = None               # "email" / "whatsapp": the message that brought the candidate in (from source_detail)
    message_text: Any = None          # accepted for older callers; never title evidence
    message_files: Any = None
    resume_text: Any = None
    skills: Any = None
    additional_resume_histories: Any = None  # one experience array per additional CV, in stored order
    candidate_source: Any = None      # crm_candidates.source survives changes to the receipt pointer
    additional_headlines: Any = None
    resume_page_texts: Any = None
    applied_orders: Any = None        # the job titles of the orders the candidate was put forward for, newest first (last resort)


def resume_fields(primary, additional) -> dict:
    """Read the same title fields from stored OCR and the narrow SQL projection."""
    def experience(resume):
        rows = resume.get("experience")
        return [row for row in rows[:MAX_HISTORY_ROWS] if isinstance(row, dict)] if isinstance(rows, list) else []

    primary = primary if isinstance(primary, dict) else {}
    extras = [doc for doc in additional[-MAX_ADDITIONAL_DOCUMENTS:] if isinstance(doc, dict)] if isinstance(additional, list) else []
    texts = []
    for resume in (primary, *extras):
        page_text = resume.get("page_text")
        pages = resume.get("pages")
        if isinstance(pages, list):
            page_text = "\n".join(page["text"][:RESUME_CHARS] for page in pages[:RESUME_PAGES]
                                  if isinstance(page, dict) and isinstance(page.get("text"), str))
        if isinstance(page_text, str) and page_text[:RESUME_CHARS].strip():
            texts.append(page_text[:RESUME_CHARS])
    return dict(headline=primary.get("designation"), resume_experience=experience(primary),
                additional_resume_histories=[experience(doc) for doc in extras],
                additional_headlines=[doc.get("designation") for doc in extras], resume_page_texts=texts)


def channel_of(source_detail: Any) -> tuple[str | None, str | None]:
    """("email" | "whatsapp", message id) from an intake pointer such as "email_message:<id>"; (None, None) otherwise."""
    text = _text(source_detail, 255)
    for prefix, channel in (("email_message:", "email"), ("whatsapp_message:", "whatsapp")):
        if text.startswith(prefix) and len(text) > len(prefix):
            return channel, text[len(prefix):]
    return None, None


def _repeats_headline(designations: list[str], headline: str) -> bool:
    """True when every job preferred only repeats the resume's own headline (the intake copies it there)."""
    if not headline:
        return False
    wanted = canonical_title(headline)
    words = set(_normal(_ascii(headline)).split())
    for value in designations:
        mine = set(_normal(_ascii(value)).split())
        if not ((wanted and canonical_title(value) == wanted) or (mine and mine <= words)):
            return False
    return True


def _from_document(evidence: Evidence, designations: list[str]) -> bool:
    mark = _text(evidence.preference_mark, 20).lower()
    if mark == "extracted":
        return True
    return mark != "manual" and _repeats_headline(designations, _text(evidence.headline, 300))


def profile_title(evidence: Evidence, today: date | None = None, *, resume_text_pending: bool = False) -> tuple[str, str] | None:
    """Select a profile title, deferring intake when the caller still has to load the resume text."""
    today = today or date.today()
    if _intake(evidence):
        # The bounded text read can contain a newer dated job than the structured profile.
        return None if resume_text_pending else _intake_title(evidence, today)
    designations = _strings(evidence.designations)
    from_document = bool(designations) and _from_document(evidence, designations)
    preferred = None
    if designations and not from_document:
        for value in designations:
            preferred = canonical_title(value)
            if preferred:
                break
    if evidence.preference_mark != MANUAL and most_recent_title(evidence.work_history, today, dated_only=True):
        dated_title = dated_experience_title(evidence, today)
        if dated_title:
            return dated_title, "experience"
    if preferred and (preferred not in GENERIC or evidence.preference_mark == MANUAL):
        return preferred, "preferred"
    latest = most_recent_title(evidence.work_history, today, evidence.resume_experience,
                               additional_resume_histories=evidence.additional_resume_histories)
    if latest and (not preferred or refines_title(preferred, latest)
                   or (latest not in GENERIC and dated_experience_title(evidence, today) == latest)):
        return latest, "experience"
    if preferred:
        return preferred, "preferred"
    for value in (_text(evidence.job_applied, 300), *(designations if from_document else ()), _text(evidence.headline, 300)):
        title = canonical_title(value) if value else None
        if title:
            return title, "resume"
    return None


_LABELLED = re.compile(
    r"^[ \t•*\-]*(?:post|position|job title|title|designation|current designation|present designation|current position|present position|"
    r"profession|occupation|trade|category|post applied(?: for)?|position applied(?: for)?|applied for(?: the post of)?|applying for|"
    r"job applied(?: for)?)[ \t]*[:\-–][ \t]*(?P<value>[^\n]{2,80})$",
    re.I | re.M,
)
_ROLE_WORD = re.compile(r"\b(?:post|position|designation|title|profession|occupation|trade|applied|applying)\b", re.I)


def _intake(evidence: Evidence) -> bool:
    return evidence.candidate_source in ("email", "whatsapp") or evidence.channel in ("email", "whatsapp")


_WORK_SECTION = re.compile(r"(?:(?:work(?:ing)?|professional|employment|career) experience|experience|employment(?: history)?|work history)(?: details)?\s*:?", re.I)
_OTHER_SECTION = re.compile(r"(?:(?:technical|key|core|professional) skills|skills|education(?:al)?|qualifications|certifications?|training|interests|references)\b", re.I)
_ROLE_LABEL = re.compile(r"^(?:role|job title|designation|position)\s*:\s*|^(?:worked|working|employed)\s+as\s+(?:an?\s+)?", re.I)
_CV_TITLE_LABEL = re.compile(r"^(?:(?:current|present) )?(?:role|title|job title|designation|occupation|profession|trade|"
                             r"(?:position|post)(?: applied for)?)\s*[:–-]\s*(.{2,80})$", re.I)


def _role_phrase(value: str) -> str | None:
    """A role in a dated CV row, such as 'Welder at Gulf Steel' or 'Role: Glass Glazier'."""
    value = value.strip(" \t•|:[],;-–—").lstrip(") ").strip()
    if not value:
        return None
    label = _ROLE_LABEL.match(value)
    phrase = value[label.end():] if label else value
    phrase = re.split(r"\t+|\s{2,}", phrase, maxsplit=1)[0]
    role = _work_designation(phrase)
    if not role or label:
        return role
    # A dated line without a label must end in a recognized role.
    normal = _normal(_GRADE.sub(" ", _ascii(role)))
    if normal in _CV_SPECIALTIES or any(
        match.end() == len(normal) for _, pattern in _RULES for match in pattern.finditer(normal)
    ):
        return role
    return None


def _cv_roles(text: str) -> tuple[list, str | None]:
    """Pair explicit roles with date ranges on the same line or the immediately following period line."""
    roles, headline, previous = [], None, ""
    section = "header"
    lines = re.split(r"[\r\n;]+|(?<=\.)\s+(?=(?:worked|working|employed) as\b)", text[:RESUME_CHARS], flags=re.I)
    for number, raw in enumerate(lines):
        line = raw.strip()
        section_name, separator, content = line.partition(":")
        if separator and _WORK_SECTION.fullmatch(section_name):
            section, previous, line = "work", "", content.strip()
        if _WORK_SECTION.fullmatch(line):
            section, previous = "work", ""
            continue
        if _OTHER_SECTION.match(line):
            section, previous = "other", ""
        if section == "other" or not line or len(line) > 300:
            previous = ""
            continue
        dates = list(_DATE.finditer(line))
        single = len(dates) == 1 and not dates[0]["present"]
        pair = len(dates) == 2 and re.fullmatch(r"\s*(?:[-–—/]|to|until|through)\s*", line[dates[0].end():dates[1].start()], re.I)
        if single or pair:
            first, last = dates[0], dates[-1]
            prefix = line[:first.start()]
            period = line[first.start():last.end()]
            if single and re.search(r"\bsince\s*$", prefix, re.I):
                period = "since " + period
            before = re.sub(r"\b(?:since|from|period|duration)\s*:?\s*$", "", prefix, flags=re.I)
            after = line[last.end():]
            role = _role_phrase(before) or _role_phrase(after)
            if not role and not (before + after).strip(" \t•|:()[],;-–—"):
                role = _role_phrase(previous)
            if role:
                roles.append({"title": role, "period": period})
                previous = ""
                continue
        if not headline:
            labelled = _CV_TITLE_LABEL.fullmatch(line)
            if labelled:
                headline = canonical_title(labelled[1], intake=True)
            elif section == "header" and number < 6:
                headline = _BY_KEY.get(line.casefold()) or _CV_SPECIALTIES.get(line.casefold())
        previous = line
        if len(roles) == MAX_HISTORY_ROWS:
            break
    return roles, headline


def _intake_title(evidence: Evidence, today: date, *, dated_only: bool = False) -> tuple[str, str] | None:
    texts = [evidence.resume_text]
    if isinstance(evidence.resume_page_texts, list):
        texts.extend(evidence.resume_page_texts[:MAX_ADDITIONAL_DOCUMENTS + 1])
    parsed = [_cv_roles(text) for text in dict.fromkeys(t[:RESUME_CHARS] for t in texts if isinstance(t, str) and t)]
    extras = evidence.additional_resume_histories
    histories = [h for h in extras[-MAX_ADDITIONAL_DOCUMENTS:] if isinstance(h, list)] if isinstance(extras, list) else []
    latest = most_recent_title(evidence.work_history, today, evidence.resume_experience, *histories,
                               *(rows for rows, _ in parsed), dated_only=True, intake=True)
    if dated_only:
        return (latest, "experience") if latest else None
    if not latest:
        # Without a dated role, use the saved history and primary CV in their listed order.
        latest = most_recent_title(evidence.work_history, today, evidence.resume_experience, intake=True)
    if latest:
        return latest, "experience"
    for raw in (evidence.headline, *_strings(evidence.additional_headlines), *(headline for _, headline in parsed)):
        title = canonical_title(raw, intake=True)
        if title:
            return title, "resume"
    for history in histories:
        title = most_recent_title(history, today, intake=True)
        if title:
            return title, "experience"
    mark = _text(evidence.preference_mark, 20).lower()
    if mark in ("manual", "extracted"):
        for raw in _strings(evidence.designations):
            title = canonical_title(raw, intake=mark == "extracted")
            if title:
                return title, "preferred" if mark == "manual" else "resume"
    return None


def dated_experience_title(evidence: Evidence, today: date) -> str | None:
    """Return the actual designation selected from dated work evidence."""
    if _intake(evidence):
        result = _intake_title(evidence, today, dated_only=True)
        return result[0] if result else None
    return most_recent_title(evidence.work_history, today, evidence.resume_experience,
                             additional_resume_histories=evidence.additional_resume_histories, dated_only=True)


def _resume_text_title(text: str) -> str | None:
    text = text[:8000]
    if not text.strip():
        return None
    for match in _LABELLED.finditer(text):
        title = canonical_title(match.group("value"))
        if title:
            return title
    # The headline: a short line of a few words among the first few under the name ("ELECTRICIAN", "Certified Pipe Fitter"),
    # naming one trade: not a sentence that happens to name one, nor a list of several ("Welder & Fabricator").
    for line in [line.strip() for line in text.splitlines() if line.strip()][:6]:
        if len(line) <= 60 and len(line.split()) <= 5 and not _ROLE_WORD.search(line) and not re.search(r"[:@\d]", line):
            named = {_TRADE_OF[match.lastgroup] for match in _TRADES.finditer(_normal(_ascii(line)))}
            if len(named) == 1:
                return named.pop()
    # Conservatively, the trade the text names most often: at least twice, and clearly more than any other.
    counts: dict[str, tuple[int, int]] = {}
    for match in _TRADES.finditer(_normal(_ascii(text))):
        title = _TRADE_OF[match.lastgroup]
        count, first = counts.get(title, (0, -match.start()))
        counts[title] = (count + 1, first)
    ranked = sorted(counts.items(), key=lambda item: item[1], reverse=True)
    if ranked and ranked[0][1][0] >= 2 and (len(ranked) == 1 or ranked[0][1][0] > ranked[1][1][0]):
        return ranked[0][0]
    return None


def text_title(evidence: Evidence, today: date | None = None) -> tuple[str, str] | None:
    """Finish selection once the bounded resume text is available."""
    if _intake(evidence):
        return _intake_title(evidence, today or date.today())
    title = _resume_text_title(evidence.resume_text if isinstance(evidence.resume_text, str) else "")
    if title:
        return title, "resume"
    for skill in _strings(evidence.skills, 200):
        title = catalogue_title(skill, generic=False)
        if title:
            return title, "skills"
    return None


def _mentioned_most(texts: Iterable[Any]) -> str | None:
    """The trade the resume text names most often, anywhere in it (ties: the one named first). Generic words ("engineer",
    "helper", "supervisor") are not trades and never count."""
    seen = dict.fromkeys(t[:RESUME_CHARS] for t in texts if isinstance(t, str) and t.strip())
    counts: dict[str, list[int]] = {}
    for match in _TRADES.finditer(_normal(_ascii("\n".join(seen)))):
        entry = counts.setdefault(_TRADE_OF[match.lastgroup], [0, match.start()])
        entry[0] += 1
    if not counts:
        return None
    return min(counts.items(), key=lambda item: (-item[1][0], item[1][1]))[0]


def last_resort_title(evidence: Evidence) -> tuple[str, str] | None:
    """Used only when every rule above found nothing (the owner's rule: no candidate with any usable evidence is left without
    a title). In order: the trade the whole resume text mentions most (even once); the job applied for; the orders the
    candidate was put forward for; the job preferred however it was filled (the intake form's). Skills alone stay a rule of
    their own (``text_title``): an e-mail or WhatsApp profile with nothing but skills is left for review."""
    texts = [evidence.resume_text]
    if isinstance(evidence.resume_page_texts, list):
        texts.extend(evidence.resume_page_texts[:MAX_ADDITIONAL_DOCUMENTS + 1])
    title = _mentioned_most(texts)
    if title:
        return title, "resume"
    for raw, source in ((_text(evidence.job_applied, 300), "resume"), *((value, "resume") for value in _strings(evidence.applied_orders)),
                        *((value, "preferred") for value in _strings(evidence.designations))):
        title = canonical_title(raw) if raw else None
        if title:
            return title, source
    return None


def derive_title(evidence: Evidence, today: date | None = None, *, last_resort: bool = False) -> tuple[str | None, str | None]:
    """(title, source) for a candidate, or (None, None) when nothing on the profile names a job. With ``last_resort`` (what the
    save hook and the refresh store) a profile the rules leave empty is given ``last_resort_title``."""
    found = profile_title(evidence, today, resume_text_pending=True) or text_title(evidence, today)
    if not found and last_resort:
        found = last_resort_title(evidence)
    return found if found else (None, None)


# ----------------------------------------------------------------------------------------------------- a typed title

def clean_typed_title(raw: Any, known: Iterable[str] = ()) -> str:
    """A title a person typed: spaces tidied; the catalogue's (or an existing title's) spelling when it is the same title
    ignoring case; Title Case only when it was typed all lower or all upper case. "" when nothing was typed. Raises
    ValueError when it is longer than MAX_LENGTH."""
    text = " ".join(str(raw or "").replace("\x00", " ").split())
    if not text:
        return ""
    if len(text) > MAX_LENGTH:
        raise ValueError(f"Use at most {MAX_LENGTH} characters for the job title.")
    key = text.casefold()
    if key in _BY_KEY:
        return _BY_KEY[key]
    for title in known:
        if isinstance(title, str) and title.casefold() == key:
            return title
    letters = [character for character in text if character.isalpha()]
    if letters and (text == text.lower() or text == text.upper()):
        return _title_case(text.split(), acronyms=False)
    return text
