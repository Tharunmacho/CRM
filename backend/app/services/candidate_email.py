"""Email addresses usable as a candidate identity."""
import unicodedata


def normalize_email(value):
    email = unicodedata.normalize("NFKC", str(value or "")).strip().lower()
    # The agency prints its shared contact address on candidate application forms.
    return "" if email == "info@careindiaoverseas.com" else email
