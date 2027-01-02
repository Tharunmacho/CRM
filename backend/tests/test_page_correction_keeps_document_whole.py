"""Correcting one page of a scan to a field that holds ONE file adds it to the pages of that scan already filed there (2 Jan 2027: the
last page of an offer letter left in Other documents). Pure: the database answer is a stub."""
from types import SimpleNamespace

from app.services.page_correction import _with_pages_already_filed


class Db:
    def __init__(self, meta):
        self.meta = meta

    def scalar(self, _statement):
        return self.meta


CURRENT = [SimpleNamespace(id="offer-v1")]


def test_a_page_corrected_to_the_offer_joins_the_offer_pages_of_the_same_scan():
    db = Db({"original_name": "Offer Letter.pdf", "split_pages": [1, 2]})
    assert _with_pages_already_filed(db, CURRENT, "signed_offer", 3, "Offer Letter.pdf", 3) == [1, 2, 3]


def test_otherwise_the_page_is_filed_on_its_own_as_before():
    same = {"original_name": "Offer Letter.pdf", "split_pages": [1, 2]}
    assert _with_pages_already_filed(Db(same), CURRENT, "passport", 3, "Offer Letter.pdf", 3) == [3]          # a field of several files
    assert _with_pages_already_filed(Db(same), [], "signed_offer", 3, "Offer Letter.pdf", 3) == [3]           # nothing filed yet
    assert _with_pages_already_filed(Db(same), CURRENT, "signed_offer", 3, "Another scan.pdf", 3) == [3]      # cut from another scan
    assert _with_pages_already_filed(Db({"original_name": "Offer Letter.pdf"}), CURRENT, "signed_offer", 3, "Offer Letter.pdf", 3) == [3]  # uploaded whole
    assert _with_pages_already_filed(Db({"original_name": "Offer Letter.pdf", "split_pages": [1, 9]}), CURRENT, "signed_offer", 3,
                                     "Offer Letter.pdf", 3) == [3]                                           # pages that do not exist
