"""An unexpected server error must still reach the browser as a normal JSON answer.

Starlette's own last-resort handler (`ServerErrorMiddleware`) wraps every other middleware, the CORS one included. A route that
raised, say, an unexpected exception therefore answered with a bare text 500 that carried no CORS headers: on a deployment where
the page and the API are on different origins (the dev server, a separate front-end domain) the browser then refused to hand the
response to the page, and the person saw the network-level "Failed to fetch" instead of a message. This middleware sits INSIDE the
CORS middleware, so the 500 it writes is decorated like any other answer and the page can show the sentence.
"""
import logging

from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

log = logging.getLogger("uvicorn.error")

SERVER_ERROR_MESSAGE = "Something went wrong on the server. Your entries were not lost. Please try again; if it keeps happening, tell your administrator."


class JsonServerErrors:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] != "http" or not scope["path"].startswith("/api/"):
            return await self.app(scope, receive, send)
        started = False

        async def tracked(message: Message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, receive, tracked)
        except Exception:
            if started:  # a half-sent answer cannot be replaced; let the server close the connection
                raise
            log.exception("Unhandled error in %s %s", scope.get("method"), getattr(scope.get("route"), "path", "/api/<unmatched>"))
            await JSONResponse(status_code=500, content={"detail": SERVER_ERROR_MESSAGE}, headers={"Cache-Control": "no-store"})(scope, receive, send)
