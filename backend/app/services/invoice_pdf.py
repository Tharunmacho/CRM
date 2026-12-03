"""Escaped, printable tax invoices from the immutable issued snapshot; no payment claims."""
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
    sample = e(snapshot.get('previewLabel'))
    html = f"""<h1>{e(issuer['companyName'])}</h1>
        <p class="issuer">HR Consultancy / Approved by Govt. of India<br>{e(issuer['address'])}<br>
        Tel. {e(issuer.get('phone'))} &nbsp; {e(issuer.get('email'))}<br>{e(issuer.get('website'))}</p>
        <hr><h2>TAX INVOICE/RECEIPT</h2><p class="mark">{sample}</p>
        <table class="details">
        <tr><td style="width:40pt">CIN</td><td style="width:255pt">:&nbsp;&nbsp;{e(issuer.get('cin'))}</td>
        <td style="width:78pt">Date of invoice</td><td>:&nbsp;&nbsp;{e(snapshot['date'])}</td></tr>
        <tr><td class="registration-gap">GSTIN</td><td class="registration-gap">:&nbsp;&nbsp;{e(issuer['gstin'])}</td>
        <td class="registration-gap">Invoice no.</td><td class="registration-gap">:&nbsp;&nbsp;{e(snapshot['number'])}</td></tr>
        <tr><td colspan="2" class="recipient-start"><b>INVOICE TO</b></td><td class="supply-start">Place of supply</td>
        <td class="supply-start">:&nbsp;&nbsp;{e(issuer.get('placeOfSupply'))}</td></tr>
        <tr><td colspan="2">{e(recipient['name'])}</td><td>State code</td><td>:&nbsp;&nbsp;{e(snapshot.get('stateCode') or '________')}</td></tr>
        <tr><td colspan="4">Passport no&nbsp;:&nbsp;&nbsp;{e(recipient.get('passport'))}</td></tr></table>
        <table class="bill"><tr><th>HSN / SAC code</th><th>Description of services</th><th>Taxable value (INR)</th></tr>
        <tr><td class="item">{e(issuer.get('sacCode'))}</td><td class="item">{e(snapshot.get('description', 'Recruitment service fee'))}</td><td class="item">{e(sums['subtotal'])}</td></tr>
        <tr><td colspan="2"><b>Total invoice value (in words)</b><br><br>Indian {e(amount_words(sums['total']))}</td>
        <td class="amount">CGST @ {e(sums['cgstRate'])}% &nbsp; {e(sums['cgst'])}<br>
        SGST @ {e(sums['sgstRate'])}% &nbsp; {e(sums['sgst'])}<br>
        <b>TOTAL &nbsp; {e(sums['total'])}</b></td></tr></table>
        {bank}<table><tr><td>Received the sum of Rs. __________ by Cash /<br>Cheque / DD No. {e(snapshot.get('paymentReference') or '__________')} dated {e(snapshot.get('paymentDate') or '__________')}</td><td>For {e(issuer['companyName'])}</td></tr>
        <tr><td><br><br>Signature of Emigrant / Remitter</td><td><br><br>Signature of Authorised Signatory</td></tr></table>
        <p class="issuer">This is a Computer Generated Invoice.</p>"""
    css = """body{font-family:serif;font-size:11pt;color:#121212}h1,h2,.issuer,.mark{text-align:center}
        h1{font-size:22pt;margin:0}h2{font-size:14pt;margin:8pt 0}.issuer{font-size:10pt;margin:3pt 0}
        .mark{font-weight:bold;font-size:10pt}table{width:100%;border-collapse:collapse;margin:16pt 0}
        td,th{padding:5pt;vertical-align:top}.bill td,.bill th{border:0.7pt solid black}
        .details{margin:8pt 0}.details td{padding:6pt 5pt}.details .registration-gap{padding-top:13pt}.details .recipient-start{padding-top:24pt}.details .supply-start{padding-top:25.1pt}.bill th{font-size:10pt}.amount{text-align:right}.bill .item{text-align:center;vertical-align:middle}"""
    stream = BytesIO()
    story = pymupdf.Story(html=html, user_css=css)
    writer = pymupdf.DocumentWriter(stream)
    page = pymupdf.Rect(0, 0, 595, 842)
    more = True
    while more:
        device = writer.begin_page(page)
        more, _ = story.place(page + (38, 34, -38, -34))
        story.draw(device)
        writer.end_page()
    writer.close()
    return stream.getvalue()
