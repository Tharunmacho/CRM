"""Which candidate document a page is, from what is printed on it (never from a file name, never over the network).

`classification.py` decides the three identity documents (resume, passport, Aadhaar). This module decides the rest of the
candidate's document fields for a page that is *not* one of those: signed offer, visa, visa stamping, medical, police clearance
(PCC), emigration clearance, insurance, invoice, advance receipt, undertaking / self declaration, air ticket, education
certificate, experience certificate, Google review and the job application form.

It is deliberately conservative. A kind needs several independent signals (distinctive wording, not one stray word), must
clearly beat every other kind, and a page that fails either test is `None`: the caller keeps what it had (the file name's kinds,
or "other"). Filing a page in the wrong field is worse than leaving it unclassified.

    classify_kind(text)      one page
    classify_kinds(texts)    a document's pages; a page with no evidence of its own may take the kind of the page before it
                             (flagged ``inherited``): when both carry the same "Page N of M" marker, when it is a readable page
                             with nothing recognised right after a page of a multi-page document (offer, visa, medical ...), or
                             an unreadable page inside a run of certificates
"""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, replace
from typing import Sequence

from . import classification as _identity

KINDS = (
    "signed_offer", "visa", "visa_stamping", "medical", "pcc", "emigration", "insurance", "invoice", "advance_receipt",
    "undertaking_letter", "air_ticket", "education_certificate", "experience_certificate", "google_review", "application_form", "interview_form",
)

MIN_TEXT = 40            # a page with less text than this carries nothing to judge
STRONG = 3               # a signal of this weight or more is distinctive wording (a title, a field only this document has)
MIN_SCORE = 4            # with at least one strong signal ...
MIN_SCORE_NO_STRONG = 7  # ... or this much weaker evidence on its own
MARGIN = 3               # a kind must beat the next one by this much once that one is itself plausible
NOISY_REAL_WORDS = 0.3   # below this share of real words a page is noisy
NOISY_MIN_SCORE = 8      # the bar on a page that does not read like language
OVERRIDE_CONFIDENCE = 0.7  # what it takes to overrule an identity guess that had no solid evidence of its own


@dataclass(frozen=True)
class KindGuess:
    kind: str | None
    confidence: float = 0.0
    reason: str = ""
    # The page had no evidence of its own and took the kind of the page before it (the same "Page N of M" document, the rest of a
    # multi-page document, or an unreadable page in a run of certificates); it is listed for a person to check.
    inherited: bool = False
    # classification.py took this page for a passport or an Aadhaar card on evidence that is not the document itself (a visa's
    # machine-readable zone, a checksum-valid number on a flight itinerary); this kind is better supported.
    overrides_identity: bool = False
    # The page is also a resume page (an education certificate or an application form read with the resume): it stays in the
    # resume AND belongs in this kind's field.
    alongside_identity: bool = False


NONE = KindGuess(None, 0.0, "")


# ---------------------------------------------------------------------------------------------- pattern building

# What OCR typically turns letters into; applied to words of five letters or more so short words never turn into noise.
_FUZZ = {"i": "[il1!|]", "l": "[li1|]", "o": "[o0]", "a": "[a@]", "s": "[s5$]"}
_SEP = r"[\W_]{0,3}"


def _word(word: str) -> str:
    return "".join(_FUZZ.get(c, c) for c in word) if len(word) >= 5 else word


class _Phrases(str):
    """A pattern built by `ph()`: the regular expression, plus the plain phrases it was built from (for the squashed form)."""
    phrases: tuple[str, ...] = ()

    def __add__(self, other: str) -> "_Phrases":  # ph(...) + r"|extra" keeps the phrases
        out = _Phrases(str.__add__(self, other))
        out.phrases = self.phrases
        return out


def ph(*phrases: str) -> str:
    """Alternation of plain phrases: words may be glued ("VisaNumber"), spaced, hyphenated or slashed, and OCR-noisy."""
    out = []
    for phrase in phrases:
        words = phrase.split()
        body = _SEP.join(_word(w) for w in words)
        out.append((r"\b" if len(words[0]) <= 4 else "") + body)
    result = _Phrases("(?:" + "|".join(out) + ")")
    result.phrases = tuple(phrases)
    return result


# ---------------------------------------------------------------------------------------------- glued text
# A second OCR engine sometimes reads a line with no spaces between the words ("TOWHOMITMAYCONCERN", "hascompleted"). The phrase
# signals then never match. For a glued line (or a page that is mostly glued) the same phrases are also looked for in a squashed
# form of the text: lower case, letters only, no spaces. A squashed phrase must be long enough (MIN_SQUASHED letters) that it does
# not turn up inside unrelated glued words. Normal spaced text is never squashed, so nothing changes there.
MIN_SQUASHED = 9
GLUED_LINE_WORD = 14      # a line of at least this many letters whose words average this many letters or more is glued
GLUED_PAGE_WORD = 9.0     # a page (60 letters or more) whose words (letters per space) average more than this is mostly glued

# compiled signal pattern -> the same phrases squashed (None when the signal has no phrase long enough)
_SQUASHED: dict["re.Pattern[str]", "re.Pattern[str] | None"] = {}


def _squash_phrase(phrase: str) -> str | None:
    letters = re.sub(r"[^a-z]", "", phrase.lower())
    return letters if len(letters) >= MIN_SQUASHED else None


def _squashed_pattern(pattern: str, extra: str = "") -> "re.Pattern[str] | None":
    squashed = sorted({sq for sq in map(_squash_phrase, getattr(pattern, "phrases", ())) if sq})
    parts = [re.escape(sq) for sq in squashed] + ([extra] if extra else [])
    return re.compile("|".join(parts)) if parts else None


def _sig(name: str, weight: int, pattern: str, flags: int = 0, squashed: str = "") -> tuple[str, int, "re.Pattern[str]"]:
    """A signal. A `ph()` pattern is also matched in squashed form automatically; `squashed` adds a hand-written regular expression
    for the squashed form (lower-case letters only) of a signal that is not a plain phrase list."""
    compiled = re.compile(pattern, re.I | flags)
    _SQUASHED[compiled] = _squashed_pattern(pattern, squashed)
    return name, weight, compiled


def _glued_form(text: str) -> str:
    """The squashed text (lower-case letters only) of the glued part of `text`, or "" when there is none (the usual case)."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    letters = sum(len(re.findall(r"[A-Za-z]", line)) for line in lines)
    spaces = sum(len(re.findall(r"\s", line)) for line in lines)
    if letters >= 60 and letters / (spaces + 1) > GLUED_PAGE_WORD:
        return "".join(re.sub(r"[^a-z]", "", line.lower()) for line in lines)
    glued = []
    for line in lines:
        n = len(re.findall(r"[A-Za-z]", line))
        if n >= GLUED_LINE_WORD and n / (len(re.findall(r"\s", line)) + 1) >= GLUED_LINE_WORD:
            glued.append(re.sub(r"[^a-z]", "", line.lower()))
    return "\n".join(glued)


# ---------------------------------------------------------------------------------------------- the signals

_SIGNALS: dict[str, tuple[tuple[str, int, "re.Pattern[str]"], ...]] = {
    "signed_offer": (
        _sig("offer title", 3, ph("offer letter", "letter of offer", "job offer", "appointment letter", "letter of appointment",
                                  "offer of employment", "employment offer", "offer of appointment", "offer you the position",
                                  "offer you the post", "offer you employment")),
        _sig("contract title", 3, r"^\W*(?:employment\W+(?:contract|agreement)|contract\W+of\W+employment)\W*$", re.M),
        _sig("pleased to offer", 3, ph("pleased to extend", "pleased to offer", "pleasure to extend", "delighted to offer",
                                       "happy to offer", "pleased to confirm your appointment")),
        _sig("accept and sign", 2, ph("accept this offer", "sign this letter", "sign and return", "accept the offer",
                                      "acceptance of this offer", "accept the terms", "signed copy of this")),
        _sig("commencement", 2, ph("commencement date", "date of joining", "joining date", "commence work", "report for duty",
                                   "anticipated commencement")),
        _sig("salary", 1, r"\b(?:basic|monthly|gross|total)\W+(?:monthly\W+)?(?:salary|wages?|pay)\b|\bsalary\W{0,3}(?:kd|aed|sar|qar|omr|bhd|rs|inr|usd|\d)"),
        _sig("accommodation", 1, ph("accommodation")),
        _sig("transportation", 1, ph("transportation", "transport provided")),
        _sig("annual leave", 1, ph("annual leave", "paid leave")),
        _sig("working hours", 1, ph("working hours", "working days", "weekly off")),
        _sig("overtime", 1, ph("overtime", "paid ot")),
        _sig("indemnity", 1, ph("indemnity", "end of service", "gratuity")),
        _sig("contract period", 1, ph("contract period", "period of contract", "duration of contract")),
        _sig("probation", 1, ph("probation")),
        _sig("offer valid", 1, ph("offer is valid", "this offer")),
        _sig("signing this offer", 2, ph("signing this offer", "considered as accepted", "take home salary", "upon signing")),
    ),
    "visa": (
        _sig("evisa", 3, ph("e visa", "electronic visa", "evisa")),
        _sig("visa number", 3, ph("visa number", "visa no", "visa ref", "visa reference")),
        _sig("entry permit", 3, ph("entry permit", "residence permit", "entry permit number")),
        _sig("visa type", 2, ph("visa type", "type of visa", "visa category", "class of visa")),
        _sig("visa document words", 2, ph("visa application", "visa approval", "visa validity", "visa issued", "visa copy",
                                          "visa letter", "visa details", "visa expiry", "visa status")),
        _sig("entries", 2, r"\bnumber\W+of\W+entries\b|\b(?:single|multiple)\W+entry\b"),
        _sig("work visa", 1, ph("work visa", "employment visa", "residence visa", "visit visa", "business visa", "work permit")),
        _sig("visa word", 1, r"\bvisa\b"),
        _sig("ministry of interior", 1, ph("ministry of interior", "general department of immigration", "immigration department",
                                           "directorate general of immigration", "gdrfa")),
        _sig("gulf state", 1, ph("state of kuwait", "kingdom of saudi arabia", "united arab emirates", "sultanate of oman",
                                 "state of qatar", "kingdom of bahrain")),
        _sig("occupation", 1, ph("occupation", "profession")),
        _sig("sponsor", 1, ph("sponsor", "employer name")),
        _sig("entry exit stamp", 1, r"\b(?:entry|exit)\W+stamp\b"),
        _sig("issue expiry", 1, r"\bissue\W+date\b[\s\S]{0,200}\bexpiry\W+date\b|\bexpiry\W+date\b[\s\S]{0,200}\bissue\W+date\b"),
    ),
    "visa_stamping": (
        _sig("stamping word", 3, ph("visa stamping", "visa stamp", "stamping slip", "stamping appointment", "stamping date")),
        _sig("embassy", 2, r"\bembass(?:y|ies)\W{0,3}o[ft]\b|\bconsulate\W+general\b|\bhigh\W+commission\W+of\b"),
        _sig("entry transit visa", 3, r"\b\w{0,2}ntr\w{0,3}\W{0,3}tr\w{2,8}\W{0,3}visa\b"),
        _sig("good for", 3, r"\bgood\W*for\W*a?\W*(?:single|several|severl|multiple)"),
        _sig("stay validity", 1, ph("residence valid", "valid for stay", "duration of stay", "period of stay")),
        _sig("vfs", 2, r"\bvfs\b|\bbls\W+international\b"),
        _sig("visa word", 1, r"\bvisa\b|\bvisia\b"),
        _sig("outside only", 1, r"\buse\W+outside\W+the\W+state\b"),
    ),
    "medical": (
        _sig("gamca", 3, ph("gamca", "wafid", "gulf health council", "gcc approved medical")),
        _sig("medical report", 3, ph("detailed candidate report", "medical examination", "medical report", "medical certificate",
                                     "medical fitness report", "medical fitness certificate", "medical test report")),
        _sig("fit statement", 3, r"\b(?:medically\W+(?:un)?fit|(?:is|was|found|declared)\W+(?:to\W+be\W+)?(?:un)?fit\W+(?:for|to)\b|(?:un)?fit\W+for\W+(?:the\W+)?(?:above|job|work|employment))"),
        _sig("gcc code", 3, r"\bg\.?\s?[cgh]\.?\s?c\.?\W{0,3}(?:code|slip)\b"),
        _sig("medical centre", 2, ph("medical center", "medical centre", "diagnostic center", "diagnostic centre", "medical examination center")),
        _sig("medical fitness", 2, ph("medical fitness", "fit to work")),
        _sig("laboratory", 2, ph("laboratory investigation", "serology", "biochemistry", "haematology", "hematology")),
        _sig("infection tests", 2, r"\b(?:hiv|hbs\W{0,2}ag|vdrl|anti\W{0,2}hcv|micro\W{0,2}filaria|malaria)\b"),
        _sig("vitals", 1, ph("blood pressure", "pulse", "haemoglobin", "hemoglobin", "blood group", "bmi")),
        _sig("exam parts", 1, ph("chest x ray", "visual acuity", "hearing", "vaccination", "urine", "stool", "cardiovascular", "genitourinary")),
        _sig("doctor", 1, r"\b(?:dr\W|mbbs|physician|doctor['’]?s?\W+(?:name|signature))"),
    ),
    "pcc": (
        _sig("pcc title", 3, ph("police clearance certificate", "police clearance", "police verification", "police certificate",
                                "police report", "certificate of good conduct", "character certificate", "police verification certificate")
            # ... or the same title with its words split or run together by OCR ("POLICE CLEARANC E CERTIFICATE").
            + r"|\bp[o0]l[il1!|]c[ec]\W{0,3}c[il1|]e[ea]r(?:\W?\w){0,6}\W{0,3}c[ec]rt\W?[il1|]f\w{2,8}"),
        _sig("no adverse", 3, ph("no adverse information", "no adverse report", "no adverse remarks", "no criminal record",
                                 "no criminal case", "criminal record", "no criminal antecedents")),
        _sig("pcc word", 2, r"\bpcc\b"),
        _sig("pcc purpose", 1, r"\bissued\W+for\W+the\W+purpose\W+of\W+(?:\w+\W+){0,3}employment|\bineligible\W+for\W+employment\b"),
        _sig("passport office", 2, ph("regional passport office", "regional passport officer", "passport seva", "passport officer",
                                      "passportindia gov in", "ministry of external affairs")),
        _sig("not valid other purpose", 1, ph("not valid for any other purpose", "not valid for any other country")),
        _sig("issuance", 1, ph("pcc issuance", "issuance date", "file number")),
        _sig("stamp of office", 1, ph("stamp of the office of issue", "signature of passport authority")),
    ),
    "emigration": (
        _sig("protector", 3, ph("protector of emigrants", "protector general of emigrants", "emigration clearance", "emigration check",
                                "emigration act", "emigrate", "e migrate", "emigration clearance certificate")),
        _sig("ecr ecnr", 3, r"\b(?:ecr|ecnr|pge|pdos?)\b"),
        _sig("emigration word", 2, ph("emigration", "emigrant")),
        _sig("pre departure", 2, ph("pre departure orientation", "pre departure")),
        _sig("recruiting agent", 2, ph("registered recruiting agent", "recruiting agent", "recruitment agency", "overseas employment")),
        _sig("migrant", 1, ph("migrant", "overseas workers", "overseas indian affairs", "ministry of external affairs")),
        _sig("clearance", 1, ph("clearance")),
    ),
    "insurance": (
        _sig("policy", 3, ph("insurance policy", "policy number", "policy no", "certificate of insurance", "sum insured",
                             "pravasi bharatiya bima", "insurance certificate", "insurance cover", "insurance coverage", "policy schedule")),
        _sig("pbby", 3, r"\bpbby\b|\birdai\b"),
        _sig("premium", 2, ph("premium")),
        _sig("insured", 2, r"\b(?:insured|insurer|policy\W*holder)\b"),
        _sig("policy period", 2, ph("policy period", "period of insurance", "date of commencement of policy")),
        _sig("insurance company", 2, ph("insurance company", "general insurance", "life insurance", "insurance co")),
        _sig("benefits", 1, ph("accidental death", "death benefit", "permanent disability", "total disability", "nominee", "beneficiary")),
        _sig("claim", 1, ph("claim")),
        _sig("insurance word", 1, ph("insurance")),
    ),
    "invoice": (
        _sig("invoice title", 3, ph("tax invoice", "invoice no", "invoice number", "invoice date", "proforma invoice", "invoice #",
                                    "commercial invoice")),
        _sig("invoice word", 1, r"\binvoices?\b"),
        _sig("bill to", 2, ph("bill to", "billed to", "ship to", "invoice to")),
        _sig("gst", 1, r"\b(?:gstin|gst\W+no|hsn|sac\W+code|vat\W+(?:no|number|reg))\b"),
        _sig("totals", 2, ph("sub total", "subtotal", "amount due", "balance due", "grand total", "total amount", "amount in words")),
        _sig("lines", 1, ph("quantity", "unit price", "description of services", "qty")),
        _sig("bank", 1, ph("bank details", "ifsc", "account number", "account no", "payment terms", "due date")),
    ),
    "advance_receipt": (
        _sig("receipt title", 3, ph("advance receipt", "payment receipt", "money receipt", "cash receipt", "receipt no", "receipt number",
                                    "receipt #", "received with thanks", "acknowledgement of payment", "acknowledgment of payment")),
        _sig("received", 2, r"\breceived\W+(?:a\W+sum|an\W+amount|rs|inr|₹|from|with\W+thanks|the\W+sum)"),
        _sig("receipt word", 2, ph("receipt")),
        _sig("towards", 2, ph("towards advance", "towards service charge", "towards registration", "towards processing", "service charge",
                              "service charges", "advance amount", "advance payment")),
        _sig("payment mode", 1, ph("mode of payment", "payment mode", "paid by", "cash", "upi", "transaction id", "neft", "cheque")),
        _sig("rupees", 1, r"\brupees\b[\s\S]{0,80}\bonly\b|₹|\brs\W?\s?\d"),
    ),
    "undertaking_letter": (
        _sig("self declaration", 4, ph("self declaration", "undertaking letter", "letter of undertaking", "declaration letter")),
        _sig("undertake", 3, ph("i hereby undertake", "i undertake", "do hereby undertake", "this undertaking", "undertaking")),
        _sig("declare", 2, ph("i hereby declare", "i do hereby declare", "i solemnly declare", "willful consent", "willing consent",
                              "of my own free will", "of my own will", "agree to abide", "obey all the above", "abide by")),
        _sig("candidate signature", 2, ph("candidate signature", "signature of candidate", "signature of the candidate", "signature of applicant",
                                          "candidate thumb impression", "thumb impression")),
        _sig("terms", 1, ph("terms and conditions", "terms conditions")),
        _sig("witness", 1, ph("witness")),
        _sig("repay", 1, ph("liable to repay", "bear the cost", "bear all expenses")),
    ),
    "air_ticket": (
        _sig("ticket words", 3, ph("e ticket", "eticket", "itinerary", "boarding pass", "ticket number", "ticket no", "booking reference",
                                   "pnr", "passenger name", "flight no", "flight number", "flight details", "air ticket")),
        _sig("booking confirmed", 2, ph("booking confirmed", "booking confirmation", "booking id", "booking status", "confirmed booking")),
        _sig("airline", 2, r"\b(?:airways|airlines?|air\W+(?:india|arabia)|indigo|emirates|etihad|kuwait\W+airways|jazeera|flydubai|spicejet|vistara|oman\W+air|qatar\W+airways|saudia)\b"),
        _sig("route", 2, r"\b(?:depart(?:s|ure)?|arriv(?:es|al))\b[\s\S]{0,300}\b(?:depart(?:s|ure)?|arriv(?:es|al))\b"),
        _sig("flight", 1, ph("flight")),
        _sig("passenger", 1, ph("passenger", "passengers")),
        _sig("baggage", 1, ph("baggage", "checked in", "cabin bag", "check in counter", "check in counters")),
        _sig("fare", 1, ph("fare rules", "fare", "carrier surcharge", "non refundable")),
        _sig("terminal", 1, ph("terminal", "gate", "seat")),
    ),
    "education_certificate": (
        _sig("certificate title", 3, ph("degree certificate", "provisional certificate", "mark sheet", "marks sheet", "marks card", "marks memo",
                                        "statement of marks", "consolidated marks", "grade card", "statement of grades",
                                        "transfer certificate", "school leaving certificate", "convocation", "hereby makes known",
                                        "admitted to the degree", "awarded the degree", "diploma certificate", "national trade certificate",
                                        "marks statement", "memorandum of marks", "grade sheet", "syndicate of the", "provisional degree",
                                        "course completion certificate")),
        # A diploma or a certificate of proficiency from a training centre or institute (a trade, a software course, an inspector's grade).
        _sig("proficiency title", 3, ph("certificate of proficiency", "demonstrated proficiency", "qualification certificate",
                                        "certificate of competency", "certificate of competence")),
        _sig("diploma award", 3, ph("having duly examined", "duly examined", "has pleasure in recognising", "has pleasure in recognizing")),
        _sig("attainment", 2, ph("this attainment", "award of diploma", "award of the diploma")),
        _sig("training programme", 4, r"\bcertify\W+that\W+[\s\S]{0,80}\bsucces\w*\W*(?:\w+\W+)?completed\W+the\W+(?:\w+\W+){0,2}training\W+program"),
        _sig("awarded", 1, r"\b(?:is|are|was|been)\W+awarded\b"),
        _sig("certificate number", 2, ph("cert no", "certificate no", "certificate number", "cert number")),
        _sig("apostille", 3, r"\bapostille\b[\s\S]{0,400}\b(?:degree|university|diploma|chancellor|registrar)\b"),
        _sig("university officer", 1, r"\b(?:vice\W+)?chancellor\b|\bregistrar\b|\bcontroller\W+of\W+examinations\b"),
        _sig("subjects", 2, r"(?:\b(?:mathematics|physics|chemistry|english|economics|biology|tamil|hindi|science|engineering\W+drawing|"
                            r"engineering\W+mechanics|computer\W+(?:science|programming))\b[\s\S]*?){4}"),
        _sig("university exam", 3, r"\buniversity\b[\s\S]{0,500}\b(?:examination|semester|marks|degree|bachelor|master)\b"),
        _sig("board", 3, ph("secondary education examination", "pre university", "higher secondary", "senior secondary", "board of secondary",
                            "board of school", "board of technical", "board of intermediate", "examination board", "technical education",
                            "council of higher", "directorate of government examinations", "department of school education")),
        _sig("sslc", 3, r"\bs\W?s\W?l\W?c\b|\bhsc\b|\bssc\b|\bpuc\b|\bi\W?t\W?i\b\W+(?:certificate|trade)"),
        _sig("register", 2, ph("register no", "registration no", "roll no", "seat no", "reg no", "enrolment no", "enrollment no")),
        _sig("marks", 2, ph("marks obtained", "total marks", "max marks", "maximum marks", "marks in words", "grade points")),
        _sig("passed exam", 2, r"\b(?:has|have)\W+(?:successfully\W+)?(?:passed|completed|qualified)\b[\s\S]{0,80}\bexamination\b|\bpassed\W+(?:the\W+)?(?:\w+\W+){0,3}examination\b"
                               r"|\b(?:declared|been)\W+passed\W+(?:\w+\W+){0,8}examination\b"),
        _sig("institution", 1, r"\b(?:university|college|polytechnic|institute|school|academy|training\W+cent(?:re|er))\b"),
        _sig("award", 1, r"\b(?:bachelor|master)\W+of\b|\bdiploma\W+in\b|\bb\W?tech\b|\bm\W?tech\b|\bb\W?com\b|\bb\W?sc\b|\bm\W?sc\b|\bmba\b"),
        _sig("class", 1, r"\b(?:first|second|third)\W+class\b|\bdistinction\b|\bcgpa\b"),
        _sig("result date", 1, ph("date of result", "month year", "year of passing", "date of issue")),
    ),
    "experience_certificate": (
        _sig("experience title", 3, ph("experience certificate", "experience letter", "service certificate", "relieving letter",
                                       "relieving certificate", "experience cum relieving", "employment certificate",
                                       "certificate of employment", "employment verification", "employment letter",
                                       "work experience certificate")),
        _sig("to whom", 2, ph("to whom it may concern", "to whomsoever it may concern", "to whom so ever it may concern", "to whom soever it may concern")),
        _sig("certify employment", 3, r"\b(?:certify|confirm\w*)\W+that\W+[\s\S]{0,250}\b(?:worked|working|employed|serving|served|associated|joined|employee|continue[sd]?|continuing)\b",
             squashed=r"(?:certify|confirm[a-z]{0,4})that.{0,150}(?:worked|working|employedas|employedwith|employedin|served|serving|associatedwith|joinedas|joinedthe|joinedon)"),
        _sig("has worked", 2, r"\b(?:has|have|had)\W+(?:been\W+)?(?:worked|working|served|serving)\b",
             squashed=r"(?:has|have|had)(?:been)?(?:worked|working|served|serving)"),
        _sig("under me", 2, r"\b(?:work(?:ed|ing)|serv(?:ed|ing))\W+under\W+(?:me|my|the\W+undersigned)\b",
             squashed=r"(?:worked|working|served|serving)under(?:me|my|theundersigned)"),
        _sig("designation", 1, ph("designation", "designated as")),
        _sig("joined", 1, ph("date of joining", "joined on", "joined the company", "joined us", "joined as")),
        _sig("was employed", 2, r"\b(?:was|is|has\W+been|had\W+been)\W+(?:employed|working|associated|engaged)\W+(?:with|in|at|by|as)\b",
             squashed=r"(?:was|is|hasbeen|hadbeen)(?:employed|working|associated|engaged)(?:with|in|at|by|as)"),
        _sig("worked with us", 2, r"\bworked\W+(?:with|for|in|as|at)\W+(?:us|our|the\W+company|m/s)\b|\bworked\W+as\b",
             squashed=r"worked(?:with|for|in|as|at)(?:us|our|thecompany|a|an|the)"),
        _sig("capacity", 2, ph("in the capacity of", "in the capacity as", "in the position of", "in the role of")),
        _sig("conduct", 1, r"\b(?:his|her)\W+(?:conduct|character|performance|work)\W+(?:was|is|has|during)\b|\bwish\W+(?:him|her)\W+(?:all|success|the\W+best|good\W+luck)|\bgood\W+luck\W+(?:in|for)\W+(?:the\W+)?(?:his|her)?\W*future"),
        _sig("leaving", 2, ph("date of leaving", "last working day", "relieved from", "resigned", "relieved of his", "relieved of her")),
        _sig("issued at request", 2, ph("issued at his request", "issued at her request", "issued on his request", "issued upon his request")),
        _sig("period", 1, r"\bfrom\W+\d{1,2}\W{0,3}[a-z0-9]{2,9}\W{0,3}\d{2,4}\W+(?:to|till|until)\W+\d{1,2}\W{0,3}[a-z0-9]{2,9}\W{0,3}\d{2,4}"),
        _sig("responsibilities", 1, ph("responsibilities included", "key responsibilities", "duties included", "his duties", "her duties")),
        _sig("signatory", 1, ph("general manager", "hr manager", "human resource manager", "human resources", "authorised signatory", "authorized signatory",
                                "training manager", "placement officer", "training officer", "personnel manager")),
        # Training at an employer (hotel, company): an intern / industrial-exposure / on-the-job training certificate or the letter an
        # institute or the employer writes about it is what the owner files with the experience letters. ("Industrial Training
        # Institute" is an ITI, an education certificate, so that wording is excluded.)
        _sig("training title", 3, ph("intern training", "internship certificate", "internship letter", "internship completion",
                                     "certificate of internship", "industrial exposure", "on the job training", "on job training",
                                     "in plant training", "inplant training", "internship training")
            + r"|\bindustrial\W+training\b(?!\W+institute)"),
        _sig("undergone training", 2, r"\bunder(?:gone|going|went)\W+(?:\w+\W+){0,6}?(?:training|internship)\b"),
        _sig("training at", 1, r"\b(?:complet\w+|undergo\w*)\W+(?:\w+\W+){0,3}?(?:training|internship)\W+(?:at|in|with)\b"),
        _sig("training period", 1, ph("training period", "period of training", "training duration", "duration of training")),
        _sig("performance", 1, ph("overall performance", "performance rating")),
        # A letter of recommendation or appreciation from an employer.
        _sig("recommendation", 3, ph("letter of recommendation", "recommendation letter", "reference letter", "letter of reference")),
        _sig("appreciation", 2, ph("letter of appreciation", "appreciation letter", "certificate of appreciation", "appreciation certificate")),
        # The wording of an employer's appreciation / testimonial / recommendation letter. Each cue is weak on its own: they add up,
        # and a page that already reads like another kind (an education, medical, offer, visa or insurance page) does not take them
        # (`_PRAISE`, `_scores`).
        _sig("testimony title", 3, r"^\W*(?:a\W+)?(?:testimon(?:y|ial)|testimony\W+letter)\W*$", re.M),
        _sig("praise testimony", 2, ph("testimonial", "testimony", "testify that", "bear testimony")),
        _sig("praise appreciation", 1, r"\bappreciat(?:e|ed|es|ing)\b|\bin\W+appreciation\b"),
        _sig("praise recommend", 1, r"\bi\W+(?:\w+\W+)?recommend\b|\brecommend(?:ed|s)?\W+(?:him|her|to\W+others|mr|ms|mrs)\b"),
        # Praise of a person's own work ("his excellent performance"), not of a project ("outstanding contribution to the project").
        _sig("praise performance", 1, r"\b(?:his|her)\W+(?:(?:excellent|outstanding|good|satisfactory|exemplary|commendable|valuable)\W+)?(?:performance|work|service|contribution|job)\b|\b(?:excellent|outstanding|exemplary|commendable)\W+performance\b"),
        _sig("praise dedication", 1, r"\b(?:dedicat(?:ed|ion)|sincer(?:e|ity)|hard\W?working|punctual|honest(?:y)?|diligen(?:t|ce)|asset\W+to)\b"),
        _sig("praise wishes", 1, r"wish\W+(?:him|her)\W+(?:all\W+)?(?:the\W+)?(?:success|best|good\W+luck)|\bgood\W+luck\b|\bfuture\W+(?:endeavou?rs?|employment|career|assignments?)\b|\bbright\W+future\b"),
        _sig("praise thanks", 1, r"\bthank(?:ing)?\W+(?:you|the\W+person|him|her|mr|ms|mrs)\b|\bto\W+the\W+satisfaction\b|\bsatisfaction\W+of\b"),
        _sig("praise team", 2, r"\b(?:was|is|were)\W+(?:a\W+)?part\W+of\W+the\W+(?:\w+\W+){0,8}?(?:team|crew|project|projects|shutdown|turnaround|turn\W+around)\b"),
        _sig("certify that", 1, ph("this is to certify that", "hereby certify that", "certify that")),
    ),
    "google_review": (
        _sig("google review", 3, ph("google review", "google reviews", "google maps", "local guide", "write a review", "review on google",
                                    "reviewed on google", "rate and review", "posted publicly", "your review")),
        _sig("stars", 2, r"★{2,}|⭐|\b[1-5]\W{0,2}(?:out\W+of\W+5\W+)?stars?\b|\bstar\W+rating\b"),
        _sig("review word", 1, r"\breviews?\b|\brating\b"),
        _sig("google word", 2, r"\bgoogle\b"),
        _sig("ago", 1, r"\b\d+\W+(?:days?|weeks?|months?|years?)\W+ago\b|\ba\W+(?:day|week|month|year)\W+ago\b"),
    ),
    "interview_form": (
        _sig("interview evaluation", 4, r"\binterview\W+evaluation\W+for[mn]\b"),
        _sig("interview assessment fields", 4, r"\binterview\W+remarks\b[\s\S]{0,180}\baccepted\b"),
        _sig("acceptance fields", 5, r"\bposition\W+accepted\W+by\W+candidate\b[\s\S]{0,120}\baccepted\W+salary\b"),
        _sig("personnel checklist", 2, ph("personnel details", "cv ref no")),
    ),
    "application_form": (
        _sig("form title", 3, r"^\W*(?:job\W+)?application\W+form\W*$|\bjob\W+application\W+form\b", re.M),
        _sig("post applied", 2, ph("post applied for", "position applied for", "applied for the post")),
        _sig("interview date", 1, ph("interview date", "date of interview")),
        _sig("salary expected", 1, ph("salary expected", "expected salary", "salary offered")),
        _sig("languages known", 1, ph("languages known")),
        _sig("employers", 1, ph("name of employer", "name of employers", "previous employer")),
        _sig("applicant", 1, ph("applicant's name", "applicants name", "name of applicant", "signature of applicant", "signature of the applicant")),
        _sig("qualification", 1, ph("educational qualification", "educational qualifications")),
    ),
}


# ---------------------------------------------------------------------------------------------- scoring

_SPACED = re.compile(r"\b(?:[A-Za-z]\s){3,}[A-Za-z]\b")


def _normalise(text: str) -> str:
    """Text as the patterns want it: compatibility characters folded, soft hyphens and zero-width marks removed, a heading
    OCR has letter-spaced ("P O L I C E") put back together."""
    text = unicodedata.normalize("NFKC", text or "")
    text = text.replace("­", "").replace("​", "").replace("‌", "").replace("‍", "")
    return _SPACED.sub(lambda match: match.group(0).replace(" ", ""), text)


# Courses on safety, first aid, fire fighting, survival or seafarer training, and an inspector's personnel certification (NDT level II),
# are certificates of attendance or competence (Other), never the education certificates the generic "training centre / proficiency"
# wording would make them.
_SAFETY_TOPIC = re.compile(r"\b(?:(?:health\W+(?:and|&)\W+)?safety\W+(?:course|training|induction|awareness|assessor)|safety\W+(?:and|&)\W+security|h2s|opito|bosiet|huet|first\W+aid|fire\W+(?:fighting|prevention)|cpr|confined\W+space|hot\W+work|survival|osha|nebosh|iosh|"
                           r"rescue|scaffold\w*|seafarers?|stcw|maritime|snt\W?tc|personnel\W+certification|ndt\W+level)\b", re.I)
_SAFETY_VETOED = {"proficiency title", "training programme", "awarded", "institution", "certificate number"}
# A background-verification or audit report quotes degrees and employers; it is none of the certificates it reports on.
_VERIFICATION_REPORT = re.compile(r"\bverification\W+(?:summary|results?|report)\b|\bverified\W+correct\b|\bbackground\W+(?:check|verification)\b", re.I)


# The weak employer-letter cues of experience_certificate: dropped when the page already reads like another kind.
_PRAISE_VETO_SCORE = 3
_PRAISE = {"praise testimony", "praise appreciation", "praise recommend", "praise performance", "praise dedication", "praise wishes",
           "praise thanks", "praise team", "certify that"}


# What a (glued) resume says; two of them and the glued text is a resume, so its wording about work and designations is not
# an experience letter's. Squashed matching is then not used at all (the page keeps what the ordinary patterns make of it).
_GLUED_RESUME = re.compile(r"curricul[ua]mvitae|careerobjective|personaldetails|personalprofile|dateofbirth|languagesknown|maritalstatus|"
                           r"educationalqualification|professionalsummary|professionalexperience|technicalskills|keyskills|"
                           r"workexperiencedetails|declaration:?ihereby")


def _glued_resume(glued: str) -> bool:
    return len(set(_GLUED_RESUME.findall(re.sub(r"[^a-z:]", "", glued)))) >= 2


def _glued_hit(pattern: "re.Pattern[str]", glued: str) -> bool:
    squashed = _SQUASHED.get(pattern) if glued else None
    return bool(squashed and squashed.search(glued))


def _scores(text: str) -> dict[str, tuple[int, list[str], bool]]:
    """kind -> (score, names of the signals that matched, whether one of them is strong)."""
    out: dict[str, tuple[int, list[str], bool]] = {}
    safety = bool(_SAFETY_TOPIC.search(text))
    report = bool(_VERIFICATION_REPORT.search(text))
    glued = _glued_form(text)
    if glued and _glued_resume(glued):
        glued = ""
    for kind, signals in _SIGNALS.items():
        if report and kind in {"education_certificate", "experience_certificate"}:
            out[kind] = (0, [], False)
            continue
        hits = [(name, weight) for name, weight, pattern in signals if (pattern.search(text) or _glued_hit(pattern, glued))
                and not (safety and kind == "education_certificate" and name in _SAFETY_VETOED)]
        if kind == "google_review" and not re.search(r"\bgoogle\b|★|⭐|\bstars?\b", text, re.I):
            hits = []
        out[kind] = (sum(w for _, w in hits), [n for n, _ in hits], any(w >= STRONG for _, w in hits))
    # A page that is already another kind (education, medical, offer ...) is not made an experience letter by praise words.
    others = max((value[0] for kind, value in out.items() if kind != "experience_certificate"), default=0)
    if others >= _PRAISE_VETO_SCORE and out.get("experience_certificate", (0,))[0]:
        _, names, _ = out["experience_certificate"]
        weights = {name: weight for name, weight, _ in _SIGNALS["experience_certificate"]}
        kept = [n for n in names if n not in _PRAISE]
        out["experience_certificate"] = (sum(weights[n] for n in kept), kept, any(weights[n] >= STRONG for n in kept))
    return out


def _confidence(score: int) -> float:
    return round(min(0.95, 0.4 + 0.06 * score), 2)


def _decide(scores: dict[str, tuple[int, list[str], bool]], noisy: bool = False) -> tuple[str | None, int, list[str], str]:
    """The winning kind of a page, or None with the reason there is none. A page that does not read like language (a poor scan,
    text read sideways) throws up chance matches, so it must clear a much higher bar."""
    floor, floor_no_strong = (NOISY_MIN_SCORE, NOISY_MIN_SCORE) if noisy else (MIN_SCORE, MIN_SCORE_NO_STRONG)
    # A letter or a marks statement is mostly ordinary wording: several modest signals together ("was employed", a date range,
    # "to whom it may concern") are the document even when none of them is a title. These two kinds need less on their own.
    own_floor = {} if noisy else {"experience_certificate": 3, "education_certificate": 4}
    plausible = {kind: value for kind, value in scores.items()
                 if (value[2] and value[0] >= floor) or value[0] >= own_floor.get(kind, floor_no_strong)}
    if not plausible:
        best = max(scores.items(), key=lambda item: item[1][0])
        return None, best[1][0], [], f"No document kind has enough evidence (best: {best[0]} {best[1][0]})."
    ranked = sorted(plausible.items(), key=lambda item: item[1][0], reverse=True)
    kind, (score, names, _) = ranked[0]
    rival_kind, rival = max(((k, v[0]) for k, v in scores.items() if k != kind), key=lambda item: item[1])
    # Two documents on one sheet (both plausible, neither far ahead) or a close call: not a guess to make.
    if (rival_kind in plausible and rival * 2 >= score) or (rival >= 3 and score - rival < MARGIN):
        return None, score, names, f"Ambiguous between {kind} ({score}) and {rival_kind} ({rival}); left unclassified."
    return kind, score, names, ""


def _unreadable(text: str, below: float = NOISY_REAL_WORDS) -> bool:
    """Whether the share of real words (four letters or more, with a vowel, no run of consonants) is under `below`."""
    tokens = re.findall(r"[A-Za-z]+", text or "")
    if len(tokens) < 40:
        return False
    real = sum(1 for token in tokens if len(token) >= 4 and re.search(r"[aeiouy]", token, re.I)
               and not re.search(r"[^aeiouy\W\d_]{5,}", token, re.I) and not re.search(r"(.)\1\1", token, re.I))
    return real / len(tokens) < below


def _noisy(text: str) -> bool:
    """A page that does not read like language: a poor scan or text read sideways is mostly one- and two-letter fragments and
    runs of consonants. Plain text, tables and forms have about half of their tokens as real words of four letters or more."""
    return _unreadable(text)


# ---------------------------------------------------------------------------------------------- identity guard

_MRZ_LINE = re.compile(r"<<|[A-Z0-9<]{9}[0-9O<][A-Z<]{3}[0-9OIBS]{6}")


def _passport_on_its_own_captions(text: str) -> bool:
    """Whether the page is a passport even if its machine-readable zone is ignored (printed captions, a "P<" zone). A visa
    carries a zone of its own ("V<"), which is why a zone alone does not make a page a passport page."""
    upper = text.upper().translate(_identity._MRZ_FILLER)
    if any(_identity._MRZ_LINE1.match(re.sub(r"\s+", "", line)) for line in upper.splitlines() if len(line.strip()) >= 28):
        return True
    kept = "\n".join(line for line in text.splitlines() if not _MRZ_LINE.search(line.upper().translate(_identity._MRZ_FILLER)))
    return _identity._is_passport(kept)


def _identity_guard(text: str) -> tuple[str, bool]:
    """(what classification.py takes the page for, whether that is solid). Solid means the page is that document: a passport
    page with its own captions or a "P<" zone, an Aadhaar card with the issuer / enrolment / VID structure, a resume page."""
    kind = _identity.classify_page(text)
    types = {kind.document_type, *kind.also}
    if "passport" in types and not _passport_on_its_own_captions(text):
        return "passport", False
    if "aadhaar" in types and not _identity._aadhaar_structure(text):
        return "aadhaar", False
    if "passport" in types:
        return "passport", True
    if "aadhaar" in types:
        return "aadhaar", True
    return kind.document_type, True


# ---------------------------------------------------------------------------------------------- the classifier


# What only a certificate has: a resume's education section names boards, institutions and awards but never these.
_CERTIFICATE_PROOF = {"certificate title", "university exam", "sslc", "register", "marks", "passed exam"}


def _reads_like_resume(text: str) -> bool:
    seed, continuation, _, _ = _identity._signals(text)
    return seed or continuation


def classify_kind(text: str) -> KindGuess:
    """The candidate document a page is, or ``kind=None`` when nothing is confidently one of them (see the module docstring)."""
    raw = text or ""
    if len(raw.strip()) < MIN_TEXT:
        return KindGuess(None, 0.0, "Too little text to tell.")
    normalised = _normalise(raw)
    scores = _scores(normalised)
    kind, score, names, why = _decide(scores, _noisy(raw))
    identity, solid = _identity_guard(raw)

    if identity not in {"passport", "aadhaar", "resume"} and (kind == "interview_form" or (kind == "application_form" and "form title" in names)):
        return KindGuess(kind, _confidence(score), f"{kind}: " + ", ".join(names), overrides_identity=True)

    if identity == "resume":
        # A resume page is the resume. Only a certificate or a form that is read together with it is also filed in its own field.
        if kind in {"education_certificate", "application_form"} and (kind == "application_form" or _identity._structure_strength(raw) < 3):
            return KindGuess(kind, _confidence(score), f"{kind}: " + ", ".join(names) + f" (score {score}); also read with the resume.",
                             alongside_identity=True)
        return KindGuess(None, 0.0, "Resume page.")
    if identity in {"passport", "aadhaar"}:
        if solid or kind is None or _confidence(score) < OVERRIDE_CONFIDENCE:
            return KindGuess(None, 0.0, f"{identity.capitalize()} page.")
        return KindGuess(kind, _confidence(score), f"{kind}: " + ", ".join(names) + f" (score {score}); the {identity} guess rested on "
                         "a machine-readable zone or a bare number, not on the document itself.", overrides_identity=True)
    if kind is None:
        return KindGuess(None, 0.0, why)
    if kind == "education_certificate" and not _CERTIFICATE_PROOF.intersection(names) and _reads_like_resume(raw):
        # "Board of Intermediate Education - A.P" under a resume's Education heading is a line of the resume, not a certificate.
        return KindGuess(None, 0.0, "Resume page (its education wording is a section of the resume, not a certificate).")
    return KindGuess(kind, _confidence(score), f"{kind}: " + ", ".join(names) + f" (score {score}).")


# "Page 2 of 3", "Page 2/3", "page 2 of 3".
_PAGE_MARK = re.compile(r"\bpage\W{0,3}(\d{1,2})\W{0,3}(?:of|/)\W{0,3}(\d{1,2})\b", re.I)


def _page_marker(text: str) -> tuple[int, int] | None:
    found = {(int(n), int(m)) for n, m in _PAGE_MARK.findall(text or "") if 1 <= int(n) <= int(m) and int(m) >= 2}
    return next(iter(found)) if len(found) == 1 else None


# The kinds that arrive as a run of similar pages (a bundle of letters or of mark sheets), and the reason `_decide` gives when a page
# has nothing of its own to judge (as against a close call between two kinds, which is not a page to fill in).
_RUN_KINDS = {"experience_certificate", "education_certificate"}
_NO_EVIDENCE = "No document kind has enough evidence"
_TOO_LITTLE = "Too little text to tell."
# The kinds whose next page, when it shows nothing of its own, is the rest of the same document (an offer letter's terms and signature
# page, a visa's second page, a medical report's results). Every content kind runs over pages except a Google review (a screenshot)
# and an advance receipt (one slip); the one-page identity documents (passport, Aadhaar, photo) and the resume are decided by
# classification.py and never reach here as a kind.
_CONTINUED_KINDS = set(KINDS) - {"google_review", "advance_receipt"}
# The reasons `classify_kind` gives a page it left to the identity reader (a resume, passport or Aadhaar page): the file is a bundle.
_IDENTITY_PAGE = re.compile(r"(Resume|Passport|Aadhaar) page\b")


def _identity_on_page(text: str) -> bool:
    """Hard evidence that a page is a passport or an Aadhaar card whatever the rest of it says: a check-digit-valid zone or number, a
    machine-readable zone, a passport title or back page, the Aadhaar card's structure. (Not a mere "passport" or "date of birth": an
    offer letter's terms name those.) Never raises."""
    try:
        evidence = _identity._evidence(text)
        return bool(evidence["passport"] or evidence["aadhaar"] or _identity._mrz(text) or _identity._PASSPORT_TITLE.search(text)
                    or _identity._aadhaar_structure(text) or _identity._passport_back_page(text))
    except Exception:
        return True


def classify_kinds(texts: Sequence[str]) -> list[KindGuess]:
    """`classify_kind` for each page of a document. A page with no kind of its own takes the kind of the page just before it only
    when both carry a "Page N of M" marker with the same M and consecutive numbers (a continuation of the same document), when it
    reads like language but shows nothing of its own right after a page of a multi-page document (`_CONTINUED_KINDS`), or when it is
    an unreadable page in a run of certificates. That guess is flagged ``inherited`` and never outranks a page's own evidence."""
    guesses = [classify_kind(text) for text in texts]
    markers = [_page_marker(text) for text in texts]
    for index in range(1, len(texts)):
        here, before = markers[index], markers[index - 1]
        previous = guesses[index - 1]
        if (guesses[index].kind is None and previous.kind is not None and here and before
                and here[1] == before[1] and here[0] == before[0] + 1 and not previous.alongside_identity):
            guesses[index] = replace(
                previous, confidence=round(min(previous.confidence, 0.6), 2), inherited=True, overrides_identity=False,
                reason=f"Page {here[0]} of {here[1]} continues page {before[0]}, which is {previous.kind}; no evidence of its own.")
    # A certificate scanned sideways or badly is gibberish. It carries no wording to judge, but it sits inside a run of certificates
    # (a bundle of experience letters or of mark sheets): it takes that kind, flagged ``inherited`` so a person checks it. Only a page
    # that does not read like language qualifies (a readable page of something else is left alone), only from a page that has a kind
    # of its own, and never when the page after it is a different kind.
    for index in range(1, len(texts)):
        previous = guesses[index - 1]
        if (guesses[index].kind is not None or previous.kind not in _RUN_KINDS or previous.inherited or previous.alongside_identity
                or not guesses[index].reason.startswith(_NO_EVIDENCE)):
            continue
        following = guesses[index + 1] if index + 1 < len(texts) else None
        if following is not None and following.kind not in (None, previous.kind):
            continue
        both_sides = following is not None and following.kind == previous.kind
        # A garbled passport or ID card page (a zone, a passport caption, an Aadhaar number) is not a certificate.
        if _identity.identity_hint(texts[index]) or _identity._other_evidence(texts[index]):
            continue
        if _unreadable(texts[index], 0.4 if both_sides else NOISY_REAL_WORDS):
            guesses[index] = replace(
                previous, confidence=round(min(previous.confidence, 0.55), 2), inherited=True, overrides_identity=False,
                reason=f"Unreadable page after a {previous.kind} page" + (" and before another" if both_sides else "")
                       + "; no wording of its own to judge, so it is taken as part of that run (check it).")
    # A page that reads like language but shows no kind of its own, directly after a page of a document that runs over several pages
    # (the terms and signature page of an offer letter, the second page of a visa, a contract or a medical report), is the rest of
    # that document: it takes that kind, flagged ``inherited`` so a person checks it. A chain of such pages all join it. Never a page
    # that was not read (the callers pass "" for it), one the identity classifier took for a passport / Aadhaar / resume page, one
    # that is two documents at once (a close call), or a page that does not read like language (the certificate-run rule above is the
    # one that may take those). Only in a file that holds that ONE document (an offer letter scanned on its own): in a bundle of several
    # documents (a resume, a passport, certificates, a medical ...) a page with nothing of its own may just as well be an unrelated
    # paper, so it is left for Other documents as before (the upload into a chosen field keeps it with that field instead, see
    # document_splitting._keep_with_claim).
    own = {guess.kind for guess in guesses if guess.kind and not guess.inherited}
    if len(own) != 1 or any(guess.kind is None and _IDENTITY_PAGE.match(guess.reason or "") for guess in guesses):
        return guesses
    for index in range(1, len(texts)):
        previous, here = guesses[index - 1], guesses[index]
        if (here.kind is not None or previous.kind not in _CONTINUED_KINDS or previous.alongside_identity
                or not (texts[index] or "").strip() or _unreadable(texts[index])
                or not (here.reason.startswith(_NO_EVIDENCE) or here.reason == _TOO_LITTLE)):
            continue
        if _identity_on_page(texts[index]):
            continue
        guesses[index] = replace(
            previous, confidence=round(min(previous.confidence, 0.55), 2), inherited=True, overrides_identity=False,
            reason=f"Page with no document kind of its own right after a {previous.kind} page; taken as the rest of that document "
                   "(check it).")
    return guesses
