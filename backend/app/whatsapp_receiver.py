"""The WhatsApp webhook receiver on its own: the Dokploy service "Care India WhatsApp" (docker-compose.whatsapp-receiver.yml).

It answers only on the paths Meta has been given, with the CRM's own verified handlers, and stores signed receipts in the CRM database;
the CRM's WhatsApp worker reads them from there. The bare /webhook is the WABA override's callback (both lines, the same app),
/whatsapp/webhook is the second line and /whatsapp/webhook/0159 the primary line. Nothing else of the CRM is served here."""
import logging

from fastapi import FastAPI
from fastapi.responses import PlainTextResponse
from sqlalchemy import text
import uvicorn

from app.api.routers.whatsapp import callback_router, secondary_webhook, tertiary_webhook, verify, verify_secondary, verify_tertiary, webhook
from app.db.session import engine

app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)
app.include_router(callback_router)
for path, handshake, delivery in (("/whatsapp/webhook", verify_secondary, secondary_webhook), ("/whatsapp/webhook/0159", verify, webhook), ("/api/whatsapp/tertiary/webhook", verify_tertiary, tertiary_webhook)):
    app.add_api_route(path, handshake, methods=["GET"], response_class=PlainTextResponse)
    app.add_api_route(path, delivery, methods=["POST"])


@app.get("/health")
def health():
    """The container's health check: up only while the database answers, because a receipt that cannot be stored is a 5xx to Meta."""
    with engine.connect() as db:
        db.execute(text("select 1"))
    return {"ok": True}


if __name__ == "__main__":
    # The webhook logs one line per delivery (accepted, refused or ignored), by ids only; nothing else configures logging in this process.
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    uvicorn.run(app, host="0.0.0.0", port=8000, access_log=False)
