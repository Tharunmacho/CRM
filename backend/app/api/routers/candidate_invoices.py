"""Authorized fee entry and automatic ticket-triggered candidate invoices."""
from decimal import Decimal
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.orm import Session

from app.db.models import User
from app.db.session import get_db
from app.services import candidate_invoices as service
from app.services.invoice_access import invoice_admin

router = APIRouter(prefix="/api", tags=["candidate-invoices"])


class InvoiceFields(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    companyName: str = Field(default="", max_length=200)
    issuerAddress: str = Field(default="", max_length=1000)
    cin: str = Field(default="", max_length=200)
    gstin: str = Field(default="", max_length=200)
    phone: str = Field(default="", max_length=200)
    email: str = Field(default="", max_length=200)
    website: str = Field(default="", max_length=200)
    bankName: str = Field(default="", max_length=200)
    bankAccount: str = Field(default="", max_length=200)
    bankIfsc: str = Field(default="", max_length=200)
    subtitle: str = Field(default="", max_length=200)
    documentTitle: str = Field(default="", max_length=200)
    remitterLabel: str = Field(default="", max_length=200)
    signatoryLabel: str = Field(default="", max_length=200)
    footerText: str = Field(default="", max_length=200)
    paymentMethod: str = Field(default="", max_length=200)
    invoiceNumber: str = Field(default="", max_length=16, pattern=r"^[a-zA-Z0-9/-]*$")
    invoiceDate: str = Field(default="", pattern=r"^(?:[0-9]{4}-[0-9]{2}-[0-9]{2})?$")
    receivedAmount: str = Field(default="", pattern=r"^(?:[0-9]{1,12}(?:[.][0-9]{1,2})?)?$")
    cgstRate: str = Field(default="", pattern=r"^(?:[0-9](?:[.][0-9]{1,2})?|[1-4][0-9](?:[.][0-9]{1,2})?|50(?:[.]0{1,2})?)?$")
    sgstRate: str = Field(default="", pattern=r"^(?:[0-9](?:[.][0-9]{1,2})?|[1-4][0-9](?:[.][0-9]{1,2})?|50(?:[.]0{1,2})?)?$")
    stateCode: str = Field(default="", pattern=r"^(?:[0-9]{2}|[A-Za-z]{2})?$")
    placeOfSupply: str = Field(default="", max_length=120)
    sacCode: str = Field(default="", max_length=20)
    country: str = Field(default="", max_length=200)
    jobTitle: str = Field(default="", max_length=200)
    clientName: str = Field(default="", max_length=200)
    description: str = Field(default="", max_length=1000)
    name: str = Field(default="", max_length=200)
    address: str = Field(default="", max_length=1000)
    passport: str = Field(default="", max_length=40)
    paymentReference: str = Field(default="", max_length=120)
    paymentDate: str = Field(default="", max_length=10)


class FeeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    fields: InvoiceFields | None = None
    serviceFee: Decimal | None = Field(gt=0, max_digits=12, decimal_places=2)
    applicationId: str | None = Field(default=None, max_length=36)
    lockVersion: int = Field(ge=0)

    @field_validator("serviceFee", mode="before")
    @classmethod
    def not_boolean(cls, value):
        if isinstance(value, bool):
            raise ValueError("Enter the actual service fee before GST")
        return value


class ReconcileIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    applicationId: str | None = Field(default=None, max_length=36)


class SettingsIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    companyName: str = Field(min_length=1, max_length=200)
    address: str = Field(min_length=1, max_length=1000)
    gstin: str = Field(min_length=15, max_length=15, pattern=r"^[A-Z0-9]{15}$")
    invoicePrefix: str = Field(default="", max_length=13, pattern=r"^[A-Za-z0-9/-]*$")
    nextNumber: int = Field(ge=1, le=999999999)
    cgstRate: Decimal = Field(ge=0, le=50, max_digits=4, decimal_places=2)
    sgstRate: Decimal = Field(ge=0, le=50, max_digits=4, decimal_places=2)
    sacCode: str = Field(min_length=1, max_length=20)
    bankName: str = Field(default="", max_length=200)
    bankAccount: str = Field(default="", max_length=100)
    bankIfsc: str = Field(default="", max_length=30)
    placeOfSupply: str = Field(default="Tamil Nadu", max_length=120)
    phone: str = Field(default=service.TEMPLATE["phone"], max_length=150)
    email: str = Field(default=service.TEMPLATE["email"], max_length=150)
    website: str = Field(default=service.TEMPLATE["website"], max_length=150)
    cin: str = Field(default=service.TEMPLATE["cin"], max_length=40)
    lockVersion: int = Field(ge=0)


def _private(response):
    response.headers["Cache-Control"] = "private, no-store"


@router.get("/candidates/{candidate_id}/invoice")
def read_invoice(candidate_id: str, response: Response, applicationId: str | None = Query(default=None, max_length=36),
                 db: Session = Depends(get_db), user: User = Depends(invoice_admin)):
    _private(response)
    return service.state(db, candidate_id, user, applicationId)


@router.get("/candidates/{candidate_id}/invoice/document")
def issued_document(candidate_id: str, applicationId: str = Query(max_length=36), download: bool = False,
                    db: Session = Depends(get_db), user: User = Depends(invoice_admin)):
    pdf, number = service.issued_pdf(db, candidate_id, user, applicationId)
    filename = quote(f"Invoice-{number.replace('/', '-')}.pdf", safe="")
    disposition = "attachment" if download else "inline"
    return Response(pdf, media_type="application/pdf", headers={
        "Cache-Control": "private, no-store", "Content-Disposition": f"{disposition}; filename*=UTF-8''{filename}"})


@router.get("/candidates/{candidate_id}/invoice/preview")
def preview_invoice(candidate_id: str, download: bool = False, applicationId: str | None = Query(default=None, max_length=36),
                    db: Session = Depends(get_db), user: User = Depends(invoice_admin)):
    pdf = service.preview_pdf(db, candidate_id, user, applicationId)
    return Response(pdf, media_type="application/pdf", headers={
        "Cache-Control": "private, no-store", "Content-Disposition": f'{"attachment" if download else "inline"}; filename="draft-invoice.pdf"'})


@router.post("/candidates/{candidate_id}/invoice/preview")
def preview_changes(candidate_id: str, body: FeeIn, db: Session = Depends(get_db), user: User = Depends(invoice_admin)):
    if body.serviceFee is None:
        raise HTTPException(422, "Enter a service fee to preview.")
    pdf = service.preview_pdf(db, candidate_id, user, body.applicationId, body.serviceFee,
                              body.fields.model_dump(exclude_unset=True) if body.fields else {})
    return Response(pdf, media_type="application/pdf", headers={"Cache-Control": "private, no-store"})


@router.put("/candidates/{candidate_id}/invoice")
def save_fee(candidate_id: str, body: FeeIn, response: Response, applicationId: str | None = Query(default=None, max_length=36),
             db: Session = Depends(get_db), user: User = Depends(invoice_admin)):
    _private(response)
    if body.applicationId and applicationId and body.applicationId != applicationId:
        raise HTTPException(422, "Choose one application for this invoice")
    return service.save_fee(db, candidate_id, user, body.serviceFee, body.lockVersion, body.applicationId or applicationId,
                            body.fields.model_dump(exclude_unset=True) if body.fields else None)


@router.post("/candidates/{candidate_id}/invoice/revise")
def revise_invoice(candidate_id: str, body: FeeIn, response: Response,
                   db: Session = Depends(get_db), user: User = Depends(invoice_admin)):
    _private(response)
    return service.revise(db, candidate_id, user, body.serviceFee, body.lockVersion, body.applicationId,
                          body.fields.model_dump(exclude_unset=True) if body.fields else {})


@router.post("/candidates/{candidate_id}/invoice/reconcile")
def reconcile(candidate_id: str, body: ReconcileIn, response: Response,
              db: Session = Depends(get_db), user: User = Depends(invoice_admin)):
    _private(response)
    return service.reconcile(db, candidate_id, user, body.applicationId)


@router.get("/invoice-settings")
def read_settings(response: Response, db: Session = Depends(get_db), user: User = Depends(invoice_admin)):
    _private(response)
    return service.settings_state(db, user)


@router.put("/invoice-settings")
def save_settings(body: SettingsIn, response: Response, db: Session = Depends(get_db), user: User = Depends(invoice_admin)):
    _private(response)
    return service.save_settings(db, user, body.model_dump(exclude={"lockVersion"}), body.lockVersion)
