from __future__ import annotations

import logging
import mimetypes
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .api import router
from .config import Settings
from .db import ReadPool
from .ingest import Ingestor

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
STATIC = Path(__file__).parent / "static"
# Older Pythons serve .webmanifest as text/plain, and Chrome then ignores the manifest.
mimetypes.add_type("application/manifest+json", ".webmanifest")


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = Settings.from_env()
    ingestor = Ingestor(settings)
    app.state.settings = settings
    app.state.ingestor = ingestor
    app.state.reads = ReadPool(settings.db_path)
    ingestor.start()
    try:
        yield
    finally:
        ingestor.stop()


def create_app() -> FastAPI:
    app = FastAPI(title="Claude Meter", lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json")
    # Refuses other Host headers, so a web page can't reach this API through DNS rebinding.
    extra = [h.strip() for h in os.environ.get("METER_ALLOWED_HOSTS", "").split(",") if h.strip()]
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1", *extra])

    @app.middleware("http")
    async def revalidate(request: Request, call_next):
        # Static assets are tiny; always revalidate (ETag) so an upgraded image never serves stale JS.
        response = await call_next(request)
        response.headers.setdefault("Cache-Control", "no-cache")
        return response

    app.include_router(router, prefix="/api")
    app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")
    return app


app = create_app()
