from app.services.order_label import order_label


def test_an_order_is_named_by_its_job_and_company():
    assert order_label("Welder", "Al Noor") == "Welder · Al Noor"
    assert order_label("  Welder ", " Al Noor  ") == "Welder · Al Noor"


def test_a_missing_part_is_left_out_and_the_label_is_never_empty_or_none():
    assert order_label("Welder", None) == "Welder"
    assert order_label(None, "Al Noor") == "Al Noor"
    assert order_label("", "  ") == "Job"
    assert order_label(None, None) == "Job"
