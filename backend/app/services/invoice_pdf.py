"""Escaped, printable tax invoices from the immutable issued snapshot; no payment claims."""
from pathlib import Path
from html import escape
from io import BytesIO
from decimal import Decimal


def amount_words(value) -> str:
    """Exact INR wording for the invoice's decimal total, not a payment receipt."""
    small = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven',
             'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen']
    tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety']
    def words(number):
        if number < 20:
            return small[number]
        if number < 100:
            return tens[number // 10] + (' ' + small[number % 10] if number % 10 else '')
        for scale, label in ((10000000, 'Crore'), (100000, 'Lakh'), (1000, 'Thousand'), (100, 'Hundred')):
            if number >= scale:
                return words(number // scale) + ' ' + label + (' ' + words(number % scale) if number % scale else '')
    paise_total = int(Decimal(str(value)) * 100)
    rupees, paise = divmod(paise_total, 100)
    return 'Rupees ' + words(rupees) + (' and ' + words(paise) + ' Paise' if paise else '') + ' Only'


def render(snapshot: dict) -> bytes:
    import pymupdf
    issuer, recipient, sums = snapshot['issuer'], snapshot['recipient'], snapshot['amounts']
    def e(value):
        return escape(str(value or '')).replace('\n', '<br>')
    bank = ''
    if issuer.get('bankName') or issuer.get('bankAccount'):
        bank = f"<p>Bank: {e(issuer.get('bankName'))}<br>Account: {e(issuer.get('bankAccount'))}<br>IFSC: {e(issuer.get('bankIfsc'))}</p>"
    email = e(issuer.get("email"))
    email_line = f' &nbsp; Email: <u>{email}</u>' if email else ""
    sample = e(snapshot.get('previewLabel'))
    html = f"""<table style="margin:0"><tr><td style="width:155pt;padding:0;vertical-align:middle"><img src="care-india-logo.png" width="205"></td><td style="padding:0"><h1>{e(issuer['companyName'])}</h1>
        <p class="issuer">{e(snapshot.get('subtitle', 'HR Consultancy / Approved by Govt. of India'))}<br>{e(issuer['address'])}<br>
        Tel. {e(issuer.get('phone'))}{email_line}<br>{e(issuer.get('website'))}</p></td><td style="width:60pt;padding:0"></td></tr></table>
        <hr><h2>{e(snapshot.get('documentTitle', 'TAX INVOICE/RECEIPT'))}</h2><p class="mark">{sample}</p>
        <table class="details">
        <tr><td style="width:40pt">CIN</td><td style="width:330pt">:&nbsp;&nbsp;{e(issuer.get('cin'))}</td>
        <td style="width:72pt">Date of invoice</td><td class="meta-value">:&nbsp;&nbsp;{e(snapshot['date'])}</td></tr>
        <tr><td class="registration-gap">GSTIN</td><td class="registration-gap">:&nbsp;&nbsp;{e(issuer['gstin'])}</td>
        <td class="registration-gap">Invoice no.</td><td class="registration-gap meta-value">:&nbsp;&nbsp;{e(snapshot['number'])}</td></tr>
        <tr><td colspan="2" class="recipient-start"><b>INVOICE TO</b></td><td class="supply-start">Place of supply</td>
        <td class="supply-start meta-value">:&nbsp;&nbsp;{e(issuer.get('placeOfSupply'))}</td></tr>
        <tr><td colspan="2">{e(recipient['name'])}</td><td>State code</td><td class="meta-value">:&nbsp;&nbsp;{e(snapshot.get('stateCode') or '________')}</td></tr>
        <tr><td colspan="4">Passport no&nbsp;:&nbsp;&nbsp;{e(recipient.get('passport'))}</td></tr></table>
        """
    css = """body{font-family:serif;font-size:11pt;color:#121212}h1,h2,.issuer,.mark{text-align:center}
        h1{font-size:22pt;margin:0}h2{font-size:14pt;margin:8pt 0}.issuer{font-size:10pt;margin:3pt 0}
        .mark{font-weight:bold;font-size:10pt}table{width:100%;border-collapse:collapse;margin:16pt 0}
        td,th{padding:5pt;vertical-align:top}.bill td,.bill th{border:0.7pt solid black}
        .details{margin:8pt 0}.details td{padding:6pt 5pt;font-size:10pt}.details .meta-value{text-align:left;padding-right:3pt}.details .registration-gap{padding-top:1pt}.details .recipient-start{padding-top:24pt}.details .supply-start{padding-top:25.1pt}.bill th{font-size:10pt}.amount{text-align:right}.bill .item{text-align:center;vertical-align:middle}"""
    paper = pymupdf.paper_rect("a4")
    doc = pymupdf.open()
    page = doc.new_page(width=paper.width, height=paper.height)
    left, right = 22, paper.width - 22
    story = pymupdf.Story(html=html, user_css=css, archive=pymupdf.Archive(str(Path(__file__).resolve().parents[1] / "assets")))
    stream = BytesIO()
    writer = pymupdf.DocumentWriter(stream)
    while True:
        device = writer.begin_page(paper)
        more, header = story.place(pymupdf.Rect(left - 16, 10, right + 16, paper.height - 48))
        story.draw(device)
        writer.end_page()
        if not more:
            break
    writer.close()
    with pymupdf.open(stream=stream.getvalue(), filetype="pdf") as headers:
        for index in range(len(headers)):
            if index:
                page = doc.new_page(width=paper.width, height=paper.height)
            page.show_pdf_page(paper, headers, index)

    cell_css = "body{margin:0;font-family:serif;font-size:10pt;line-height:1.2}"
    def cell(x0, y0, x1, y1, content, align="left", border=True, middle=False):
        rect = pymupdf.Rect(x0, y0, x1, y1)
        if border:
            page.draw_rect(rect, color=(0, 0, 0), width=0.65)
        inner = rect + (5, 4, -5, -3)
        markup = f'<div style="text-align:{align}">{content}</div>'
        if middle:
            measure = pymupdf.Story(html=markup, user_css=cell_css)
            _, bounds = measure.place(pymupdf.Rect(0, 0, inner.width, 10000))
            inner.y0 += max(0, (inner.height - pymupdf.Rect(bounds).height) / 2)
        page.insert_htmlbox(inner, markup, css=cell_css)

    top = max(314, pymupdf.Rect(header).y1 + 12)
    if top + 412 > paper.height - 38:
        page = doc.new_page(width=paper.width, height=paper.height)
        top = 32
    width = right - left
    sac, tax, value = [left + width * fraction for fraction in (0.13, 0.67, 0.85)]
    body, summary = top + 39, top + 202
    heading = "CONSULTANCY CHARGES FOR MANPOWER RECRUITMENT"
    description = snapshot.get("description") or heading
    position, client, country = (snapshot.get(key) or "" for key in ("jobTitle", "clientName", "country"))
    legacy_details = ", ".join(filter(None, (position, client, country)))
    if description in {"Recruitment service fee", f"Recruitment service fee - {country}", f"Recruitment service fee - {legacy_details}"}:
        description = heading
    if country.upper() in {"UAE", "UNITED ARAB EMIRATES"}:
        country = "United Arab Emirates (UAE)"
    service_lines = [f"<b>{e(description)}</b>", ""]
    for label, text in (("Position", position), ("Client Name", client), ("Country", country)):
        if text:
            service_lines.append(f"<b>{label}:</b> {e(text)}")
    for start, end, label, data, align in (
        (left, sac, "HSN / SAC Code", e(issuer.get("sacCode")), "left"),
        (sac, value, "Description of Services", "<br>".join(service_lines), "left"),
        (value, right, "Taxable value", e(sums["subtotal"]), "right"),
    ):
        cell(start, top, end, body, f"<b>{label}</b>", "center", middle=True)
        cell(start, body, end, summary, data, align)
    bottom = summary + 75
    cell(left, summary, tax, bottom,
         f"<b>Total invoice value (in words)</b><br><br>Indian {e(amount_words(sums['total']))}")
    for index, (label, amount) in enumerate((
        (f"CGST @ {e(sums['cgstRate'])}%", e(sums['cgst'])),
        (f"SGST @ {e(sums['sgstRate'])}%", e(sums['sgst'])),
        ("<b>TOTAL</b>", f"<b>{e(sums['total'])}</b>"),
    )):
        y = summary + 25 * index
        cell(tax, y, value, y + 25, label, "center")
        cell(value, y, right, y + 25, amount, "right")
    receipt = bottom + 38
    if bank:
        cell(left, receipt, right, receipt + 52, bank, border=False)
        receipt += 54
    if receipt + 108 > paper.height - 40:
        page = doc.new_page(width=paper.width, height=paper.height)
        receipt = 40
    cell(left, receipt, tax, receipt + 53,
         f"Received the sum of Rs. {e(snapshot.get('receivedAmount') or '__________')} by {e(snapshot.get('paymentMethod', 'Cash'))} /<br><br>Cheque / DD No. {e(snapshot.get('paymentReference') or '__________')} dated {e(snapshot.get('paymentDate') or '__________')}", border=False)
    cell(tax, receipt + 20, right, receipt + 55, f"<b>For {e(issuer['companyName'])}</b>", "center", border=False)
    signatures = max(receipt + 86, paper.height - 100)
    cell(left, signatures, tax, signatures + 34, f"<b>{e(snapshot.get('remitterLabel', 'Signature of Emigrant / Remitter'))}</b>", border=False)
    cell(tax, signatures, right, signatures + 34, f"<b>{e(snapshot.get('signatoryLabel', 'Signature of Authorised Signatory'))}</b>", "center", border=False)
    cell(left, paper.height - 33, right, paper.height - 8, e(snapshot.get("footerText", "This is a Computer Generated Invoice.")), "center", False)
    return doc.tobytes(garbage=4, deflate=True)
