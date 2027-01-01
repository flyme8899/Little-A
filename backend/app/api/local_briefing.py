"""Wave UX-3 PR-UX3A 本机只读桥接 HTTP 路由（前缀 /api/local-briefing，仅 3 个纯 GET，默认 OFF）。

安全边界：
- `_OffGateFirstAPIRoute` 在 solve_dependencies / Query 校验 / 鉴权 / 任何 os.stat/open/scandir 之前
  先判 `local_briefing_bridge_enabled`，OFF 一律 404 且 0 磁盘前置开销。
- 根目录 `local_briefing_root` 仅从服务端 settings 读取；Query/Header 携带覆盖参数一律 422，
  未知多余 Query 参数、重复 Query 参数一律 422（静态 detail，不回显输入，0 路径/异常泄露）。
- 本机/认证门禁 fail-closed：未配置鉴权时仅接受真实 request.client.host 回环直连且拒绝一切代理
  转发头（防伪造 XFF/X-Real-IP），非本机回环统一 404；已配置鉴权时要求有效会话（否则 401）。
"""
from __future__ import annotations

from collections.abc import Callable, Coroutine
from typing import Any, TypeVar

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response
from fastapi.routing import APIRoute
from pydantic import BaseModel, ValidationError

from app.api import auth as auth_api
from app.config import settings
from app.services import auth as auth_service
from app.services import local_briefing_bridge as bridge
from app.services.local_briefing_bridge import (
    DailyQuery,
    DailyResponse,
    RedlistQuery,
    RedlistResponse,
    StatusQuery,
    StatusResponse,
)


def _enabled() -> bool:
    val = getattr(settings, "local_briefing_bridge_enabled", False)
    return type(val) is bool and val is True


class _OffGateFirstAPIRoute(APIRoute):
    """在 solve_dependencies（Query 参数解析校验与 Depends）之前先跑 OFF 门，确保 OFF 优先 404。"""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        inner = super().get_route_handler()

        async def guarded_handler(request: Request) -> Response:
            if not _enabled():
                raise HTTPException(status_code=404, detail="Not Found")
            resp: Response = await inner(request)
            return resp

        return guarded_handler


router = APIRouter(
    prefix="/api/local-briefing",
    tags=["local-briefing"],
    route_class=_OffGateFirstAPIRoute,
)

_PROXY_HEADERS = frozenset({
    "forwarded",
    "via",
    "x-real-ip",
    "cf-connecting-ip",
    "true-client-ip",
    "x-client-ip",
})

_FORBIDDEN_ROOT_HEADERS = frozenset({
    "local-briefing-root",
    "x-local-briefing-root",
    "briefing-root",
    "x-briefing-root",
    "local-briefing-path",
    "x-local-briefing-path",
    "briefing-path",
    "x-briefing-path",
    "root",
    "x-root",
    "path",
    "x-path",
})

_QT = TypeVar("_QT", bound=BaseModel)


def _root() -> str:
    val = getattr(settings, "local_briefing_root", "")
    return val if isinstance(val, str) else ""


def _access_gate(request: Request) -> None:
    """既有认证 + 本机回环访问门禁（fail-closed，0 文件/业务逻辑前置）。"""
    if auth_service.is_configured():
        user = getattr(request.state, "auth_user", None)
        if isinstance(user, str) and user:
            return
        token = request.cookies.get(auth_api.COOKIE_NAME)
        if token and auth_service.is_valid_session(token):
            return
        raise HTTPException(status_code=401, detail="unauthorized")

    # 未启用认证：仅允许真实直连回环，且严禁任何代理转发头绕过
    for raw_name in request.headers:
        lowered = raw_name.lower()
        if lowered in _PROXY_HEADERS or lowered.startswith("x-forwarded-"):
            raise HTTPException(status_code=404, detail="Not Found")
    peer = request.client.host if request.client else None
    if not bridge.is_loopback_peer(peer):
        raise HTTPException(status_code=404, detail="Not Found")


def _parse_query(request: Request, model_cls: type[_QT]) -> _QT:
    for raw_name in request.headers:
        if raw_name.lower().replace("_", "-") in _FORBIDDEN_ROOT_HEADERS:
            raise HTTPException(status_code=422, detail="forbidden_config_override")

    keys = list(request.query_params.keys())
    for k in keys:
        if len(request.query_params.getlist(k)) > 1:
            raise HTTPException(status_code=422, detail="invalid_query_parameter")
    payload = {k: request.query_params.get(k) for k in set(keys)}
    try:
        return model_cls.model_validate(payload)
    except ValidationError:
        raise HTTPException(status_code=422, detail="invalid_query_parameter") from None


def _validate_date_param(raw_date: str | None) -> None:
    if raw_date is None:
        return
    try:
        bridge.parse_strict_date(raw_date)
    except bridge.BridgeError:
        raise HTTPException(status_code=422, detail="invalid_query_parameter") from None


@router.get("/status", response_model=StatusResponse)
def get_status(request: Request) -> StatusResponse:
    _access_gate(request)
    _parse_query(request, StatusQuery)
    return bridge.get_status(_root())


@router.get("/daily", response_model=DailyResponse)
def get_daily(request: Request) -> DailyResponse:
    _access_gate(request)
    q = _parse_query(request, DailyQuery)
    _validate_date_param(q.date)
    return bridge.get_daily(_root(), q.date)


@router.get("/redlist", response_model=RedlistResponse)
def get_redlist(request: Request) -> RedlistResponse:
    _access_gate(request)
    q = _parse_query(request, RedlistQuery)
    _validate_date_param(q.date)
    norm_sym = bridge.normalize_symbol(q.symbol)
    if norm_sym is None:
        raise HTTPException(status_code=422, detail="invalid_symbol")
    try:
        return bridge.get_redlist(_root(), q.date, norm_sym)
    except bridge.BridgeError:
        raise HTTPException(status_code=422, detail="invalid_symbol") from None
