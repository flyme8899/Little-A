"""Item 151 Phase 1 独立可逆事件簇。

- 复制 ``hot_events.py`` 金十电头清洗纯函数（0 改动 ``hot_events.py``，
  ``HOT_RULES_VERSION=10`` 不变）。
- 10 分钟候选窗 + 复合键（normalized_url / normalized_title / body_fingerprint /
  entities / event_type），双向可逆映射 source_record ↔ cluster_id。
- 三条禁并反例 100% 拒并：C-NEG-1 不同国家同名宏观指标、C-NEG-2 同一指标
  初值 vs 修订值、C-NEG-3 10 分钟内不同主体同类动作。
- 纯函数：同输入（含打乱顺序）输出 0-bit 确定性。
"""
from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from typing import Any

_CST = timezone(timedelta(hours=8))
DEFAULT_WINDOW_MINUTES = 10
SIMILARITY_THRESHOLD = 0.72

# ======================================================================
# 以下为 hot_events.py:542-620 金十电头清洗纯函数/正则的只读副本（0 改原文件）
# ======================================================================
_SOURCE_HEADS = (
    "财联社", "华尔街见闻", "证券时报", "上海证券报", "中国证券报",
    "第一财经", "澎湃新闻", "新浪财经", "新华社", "界面新闻",
    "央视财经", "格隆汇", "金十数据", "金十", "经济日报",
    "路透社", "路透", "彭博社", "彭博", "南华早报",
)
_SOURCE_NAMES = frozenset(_SOURCE_HEADS)
_SOURCE_ALT = "|".join(sorted(_SOURCE_NAMES, key=len, reverse=True))
_SOURCE_BRACKET = re.compile(r"^(?:【[^】]{1,16}】|\[[^\]]{1,16}\]|（[^）]{1,12}）|\([^)]{1,12}\))")
# 残缺的前导标签，例如「新增隐债】」。成对的【】在后面整段去掉。
_BROKEN_BRACKET = re.compile(r"^[^【】\[\]]{1,16}[】\]]")
_BRACKET_PAIR = re.compile(r"【[^】]*】|\[[^\]]*\]")
_STRAY_BRACKET = re.compile(r"[【】\[\]]")
_SOURCE_DATELINE = re.compile(
    r"^(?:"
    r"(?:" + _SOURCE_ALT + r")\s*(?:\d{4}\s*年\s*)?(?:\d{1,2}\s*月\s*\d{1,2}\s*日\s*)?(?:电|讯)"
    r"|"
    r"(?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*日\s*讯"
    r")"
    r"[，,：:\s]*"
)
_TRAILING_SOURCE_DATELINE = re.compile(
    r"(?:" + _SOURCE_ALT + r")\s*"
    r"(?:\d{4}\s*年\s*)?"
    r"\d{1,2}\s*月\s*\d{1,2}\s*日\s*"
    r"(?:电|讯)\s*$"
)
_SOURCE_LABEL = re.compile(
    r"^(?:(?:" + _SOURCE_ALT + r")(?:报道|快讯|讯|电)?|快讯|突发|独家|刚刚)[：:|｜]"
)
_BROKER_NOTE = re.compile(
    r"^(?!(?:国务院|发改委|工信部|证监会|财政部|央行|国资委|商务部|美联储|政治局|欧央行))"
    r"[\u4e00-\u9fff]{2,8}(?:电新|计算机|研究)[\u4e00-\u9fffA-Za-z0-9]{0,16}称"
)
_LEADING_ECONOMIC_DAILY = re.compile(r"^经济日报")
_BROKER_HOUSES = (
    "天风", "招商", "中信", "华泰", "中金", "国泰君安", "海通", "广发", "兴业",
    "申万", "国信", "安信", "方正", "长江", "东吴", "浙商", "中泰", "国金", "光大",
)
_BROKER_DESKS = ("计算机", "电新", "研究", "策略")
_BROKER_HOUSE = "|".join(sorted(_BROKER_HOUSES, key=len, reverse=True))
_BROKER_DESK = "|".join(_BROKER_DESKS)
_BROKER_TEAM_LEAD = re.compile(rf"^(?:{_BROKER_HOUSE})(?:{_BROKER_DESK})[：:]")
_BROKER_TEAM_TAIL = re.compile(rf"(?:{_BROKER_HOUSE})(?:{_BROKER_DESK})$")
_REUTERS_TAIL = re.compile(r"(?:[-|｜]\s*)?(?:Reuters|路透社|路透)$")
_CLOCK_PREFIX = re.compile(r"^(?:\d{1,2}[:：]\d{2})+")
_MINUTE_BEFORE_BRACKET = re.compile(r"^\d{1,2}(?=【)")
_LEFTOVER_MINUTE = re.compile(r"^\d{1,2}(?![年月日号点时分])(?=[\u4e00-\u9fff])")
_TRAILING_ELLIPSIS = re.compile(r"(?:\.{2,}|…+|。{2,})+$")
_FILE_EXT = re.compile(r"(?i)\.(?:pdf|docx?|xlsx?|pptx?|txt|csv)$")
_COMPACT_DATE = r"20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])"
_DASHED_DATE = r"20\d{2}[-./](?:0?[1-9]|1[0-2])[-./](?:0?[1-9]|[12]\d|3[01])"
_FILE_DATE = re.compile(
    rf"(?:(?<=[-_—–])(?:{_COMPACT_DATE}|{_DASHED_DATE})(?!\d)"
    rf"|(?<!\d)(?:{_COMPACT_DATE}|{_DASHED_DATE})(?=[#＃]))"
)
_REPORT_KINDS = ("更新", "报告", "研报", "点评", "周报", "日报", "月报", "纪要", "简报")
_REPORT_PREFIX = re.compile(
    r"^(?:[\u4e00-\u9fffA-Za-z0-9]{1,24}(?:" + "|".join(_REPORT_KINDS) + r"))"
    r"[-_—–]+"
    r"(?:20\d{6}|20\d{2}[-./](?:0?[1-9]|1[0-2])[-./](?:0?[1-9]|[12]\d|3[01]))"
    r"[-_—–]*"
)


@lru_cache(maxsize=8192)
def _compact(text: str, *, keep_quotes: bool = False) -> str:
    body = re.sub(r"\s+", "", (text or "").strip())
    marks = "，。！？、；："
    if not keep_quotes:
        marks += "\"'“”"
    return body.strip(marks)


def _looks_like_report_file(text: str) -> bool:
    body = _FILE_EXT.sub("", _compact(text))
    if not body:
        return False
    if _FILE_DATE.search(body):
        return True
    return any(body.endswith(kind) for kind in _REPORT_KINDS)


def _strip_report_label(text: str, *, keep_quotes: bool = False) -> str:
    body = _FILE_EXT.sub("", _compact(text, keep_quotes=keep_quotes))
    parts = re.split(r"[#＃]", body)
    if len(parts) >= 2 and _looks_like_report_file(parts[0]):
        body = _compact("".join(parts[1:]), keep_quotes=keep_quotes)
    elif len(parts) >= 2:
        body = _compact("".join(parts), keep_quotes=keep_quotes)
    body = _REPORT_PREFIX.sub("", body)
    body = _FILE_DATE.sub("", body)
    return body.strip("-_—–#＃")


@lru_cache(maxsize=8192)
def _strip_source_prefix(text: str, *, keep_quotes: bool = False) -> str:
    body = _compact(text, keep_quotes=keep_quotes)
    body = _CLOCK_PREFIX.sub("", body)
    body = _MINUTE_BEFORE_BRACKET.sub("", body)
    changed = True
    while body and changed:
        changed = False
        for pattern in (
            _SOURCE_BRACKET, _SOURCE_DATELINE, _SOURCE_LABEL,
            _BROKER_NOTE, _BROKER_TEAM_LEAD, _LEADING_ECONOMIC_DAILY,
        ):
            updated = pattern.sub("", body, count=1)
            if updated != body:
                body = updated.lstrip("，。！？、；：")
                changed = True
    body = _TRAILING_SOURCE_DATELINE.sub("", body)
    body = _BROKER_TEAM_TAIL.sub("", body)
    body = _REUTERS_TAIL.sub("", body)
    body = _BROKEN_BRACKET.sub("", body)
    body = _BRACKET_PAIR.sub("", body)
    body = _STRAY_BRACKET.sub("", body)
    body = _LEFTOVER_MINUTE.sub("", body)
    body = _TRAILING_ELLIPSIS.sub("", body)
    body = _strip_report_label(body, keep_quotes=keep_quotes)
    marks = "，。！？、；："
    if not keep_quotes:
        marks += "\"'“”"
    return body.strip(marks)


def clean_jin10_headline(text: str) -> str:
    """清洗金十电头/来源前缀/钟点/括号（与 hot_events 现有口径一致）。"""
    return _strip_source_prefix(text or "")


# ======================================================================
# 实体/指标/主体抽取与归一化
# ======================================================================
_COUNTRY_ALIASES: dict[str, tuple[str, ...]] = {
    "中国": ("中国", "国内", "我国", "中方"),
    "美国": ("美国", "美方", "美联储"),
    "欧元区": ("欧元区", "欧盟", "欧洲央行", "欧央行"),
    "日本": ("日本", "日方", "日本央行"),
    "英国": ("英国", "英方", "英国央行"),
    "德国": ("德国",),
    "法国": ("法国",),
    "韩国": ("韩国",),
    "印度": ("印度",),
    "澳大利亚": ("澳大利亚", "澳洲"),
    "加拿大": ("加拿大",),
    "瑞士": ("瑞士",),
    "香港": ("香港",),
    "新加坡": ("新加坡",),
    "俄罗斯": ("俄罗斯",),
    "巴西": ("巴西",),
    "土耳其": ("土耳其",),
    "墨西哥": ("墨西哥",),
    "沙特": ("沙特",),
    "印度尼西亚": ("印度尼西亚", "印尼"),
    "新西兰": ("新西兰",),
    "挪威": ("挪威",),
    "瑞典": ("瑞典",),
}

_CHINESE_INDICATORS = (
    "核心消费者物价指数", "核心CPI", "核心PPI", "消费者物价指数", "制造业PMI",
    "服务业PMI", "综合PMI", "工业增加值", "社会消费品零售总额", "社会消费品零售",
    "固定资产投资", "外汇储备", "社会融资规模", "社会融资", "新增人民币贷款",
    "新增贷款", "消费者信心指数", "消费者信心", "工业产出", "零售销售",
    "贸易差额", "贸易顺差", "贸易逆差", "贸易帐", "失业率", "非农就业", "非农",
    "基准利率", "利率决议", "通胀率", "房价指数", "出口", "进口", "社融",
)
_LATIN_INDICATORS = ("CPI", "PPI", "GDP", "PMI", "M2", "M1", "LPR", "MLF")
_LATIN_INDICATOR_RE = re.compile(
    r"(?<![A-Za-z])(" + "|".join(_LATIN_INDICATORS) + r")(?![A-Za-z])", re.IGNORECASE
)
_REVISION_MARKERS = (
    "修正", "修订", "上修", "下修", "更正", "校正", "重新公布",
    "revised", "revision", "corrected",
)
_ACTION_KEYWORDS = (
    "回购", "增持", "减持", "收购", "并购", "重组", "分红", "派息", "业绩预告",
    "业绩快报", "中标", "签署", "签约", "合作", "涨价", "提价", "降价", "降息",
    "加息", "降准", "制裁", "立案", "处罚", "退市", "上市", "发行", "融资",
    "定增", "配股", "询价", "解禁", "停牌", "复牌", "爆雷", "违约",
)
_SUBJECT_RE = re.compile(
    r"[\u4e00-\u9fffA-Za-z0-9]{1,14}?(?:股份|科技|集团|公司|银行|证券|能源|汽车|"
    r"电子|医药|控股|基金|交易所|矿业|钢铁|地产)"
)
_NUMBER_RE = re.compile(r"(?<![\d.])[-+]?\d+(?:\.\d+)?%?")
_PUNCT_RE = re.compile(r"[\s\u3000]+")


def _parse_aware(value: str | datetime) -> datetime:
    if isinstance(value, datetime):
        dt = value
    else:
        text = str(value).strip()
        if not text:
            raise ValueError("事件簇记录缺少 pub_time")
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError("事件簇 pub_time 必须带时区")
    return dt.astimezone(_CST)


def _fmt_iso(dt: datetime) -> str:
    return dt.astimezone(_CST).isoformat()


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _normalize_entities(value: str) -> str:
    body = _strip_source_prefix(str(value or ""))
    return body.strip()


def _normalize_text(text: str) -> str:
    body = _strip_source_prefix(text or "")
    body = _PUNCT_RE.sub("", body)
    body = body.translate(
        str.maketrans(
            "",
            "",
            "，。！？、；：,.!?;:（）()【】[]{}<>《》〈〉“”\"'‘’「」『』《》—－-～~·",
        )
    )
    return body.lower()


def _normalize_url(url: str) -> str:
    raw = (url or "").strip()
    if not raw:
        return ""
    raw = raw.split("#", 1)[0]
    if "?" in raw:
        base, query = raw.split("?", 1)
        kept = [
            part
            for part in query.split("&")
            if part and not part.split("=", 1)[0].lower().startswith("utm_")
        ]
        raw = base + ("?" + "&".join(kept) if kept else "")
    raw = raw.rstrip("/")
    if "://" in raw:
        scheme, rest = raw.split("://", 1)
        if "/" in rest:
            host, path = rest.split("/", 1)
            raw = f"{scheme.lower()}://{host.lower()}/{path}"
        else:
            raw = f"{scheme.lower()}://{rest.lower()}"
    return raw


def _extract_countries(text: str, explicit: Iterable[str]) -> tuple[str, ...]:
    found: set[str] = set()
    haystack = text or ""
    for item in explicit or ():
        token = str(item).strip()
        for canon, aliases in _COUNTRY_ALIASES.items():
            if token == canon or token in aliases:
                found.add(canon)
    for canon, aliases in _COUNTRY_ALIASES.items():
        if any(alias in haystack for alias in aliases):
            found.add(canon)
    return tuple(sorted(found))


def _extract_indicators(text: str, explicit: Iterable[str]) -> tuple[str, ...]:
    found: set[str] = set()
    haystack = text or ""
    for item in explicit or ():
        token = str(item).strip()
        if not token:
            continue
        upper = token.upper()
        if upper in _LATIN_INDICATORS:
            found.add(upper)
        elif token in _CHINESE_INDICATORS:
            found.add(token)
    for term in _CHINESE_INDICATORS:
        if term in haystack:
            found.add(term)
    for match in _LATIN_INDICATOR_RE.findall(haystack):
        found.add(match.upper())
    return tuple(sorted(found))


def _extract_subjects(text: str, explicit: Iterable[str]) -> tuple[str, ...]:
    countries = set(_extract_countries("", explicit))
    indicators = set(_extract_indicators("", explicit))
    found: set[str] = set()
    for item in explicit or ():
        token = _normalize_entities(str(item))
        if not token:
            continue
        if token in countries or token in indicators:
            continue
        if any(
            token == canon or token in aliases
            for canon, aliases in _COUNTRY_ALIASES.items()
        ):
            continue
        found.add(token)
    for match in _SUBJECT_RE.findall(text or ""):
        token = match.strip()
        if len(token) >= 2 and not any(kw in token for kw in _ACTION_KEYWORDS):
            found.add(token)
    return tuple(sorted(found))


def _extract_revision(text: str, record: dict[str, Any]) -> bool:
    for key in ("is_revision", "revision"):
        if isinstance(record.get(key), bool):
            return bool(record[key])
    haystack = (text or "").lower()
    return any(marker.lower() in haystack for marker in _REVISION_MARKERS)


def _extract_values(text: str) -> tuple[str, ...]:
    values: set[str] = set()
    for match in _NUMBER_RE.findall(text or ""):
        raw = match.rstrip("%").lstrip("+")
        try:
            from decimal import Decimal

            values.add(str(Decimal(raw).normalize()))
        except Exception:  # noqa: BLE001
            values.add(raw)
    return tuple(sorted(values))


def _extract_actions(text: str) -> tuple[str, ...]:
    haystack = text or ""
    return tuple(sorted({kw for kw in _ACTION_KEYWORDS if kw in haystack}))


def _bigrams(text: str) -> set[str]:
    if not text:
        return set()
    if len(text) == 1:
        return {text}
    return {text[i : i + 2] for i in range(len(text) - 1)}


def _similarity(a: str, b: str) -> float:
    if not a and not b:
        return 1.0
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    ga = _bigrams(a)
    gb = _bigrams(b)
    if not ga or not gb:
        return 0.0
    return len(ga & gb) / len(ga | gb)


@dataclass(frozen=True)
class _Record:
    source: str
    source_record_id: str
    record_key: str
    pub_time: str
    pub_ts: float
    title: str
    content: str
    raw_url: str
    normalized_url: str
    cleaned_text: str
    normalized_title: str
    normalized_body: str
    body_fingerprint: str
    entities: tuple[str, ...]
    countries: tuple[str, ...]
    indicators: tuple[str, ...]
    subjects: tuple[str, ...]
    actions: tuple[str, ...]
    value_set: tuple[str, ...]
    is_revision: bool
    event_type: str
    explicit_event_type: str
    canonical_input: str

    def to_member(self) -> dict[str, Any]:
        return {
            "source": self.source,
            "source_record_id": self.source_record_id,
            "record_key": self.record_key,
            "pub_time": self.pub_time,
            "title": self.title,
            "raw_url": self.raw_url,
            "normalized_url": self.normalized_url,
            "normalized_title": self.normalized_title,
            "body_fingerprint": self.body_fingerprint,
            "entities": list(self.entities),
            "countries": list(self.countries),
            "indicators": list(self.indicators),
            "subjects": list(self.subjects),
            "actions": list(self.actions),
            "value_set": list(self.value_set),
            "is_revision": self.is_revision,
            "event_type": self.event_type,
        }


def _prepare_record(raw: dict[str, Any]) -> _Record:
    source = str(raw.get("source") or "jin10_mcp")
    raw_title = str(raw.get("title") or raw.get("headline") or "")
    raw_content = str(raw.get("content") or raw.get("text") or "")
    raw_url = str(raw.get("url") or raw.get("raw_url") or "")
    normalized_url = _normalize_url(raw_url)
    source_record_id = str(
        raw.get("source_record_id")
        or raw.get("id")
        or normalized_url
        or raw_title
        or raw_content
    )
    if not source_record_id:
        raise ValueError("事件簇记录缺少可标识的 source_record_id/url/title")
    record_key = f"{source}:{source_record_id}"
    pub_dt = _parse_aware(raw["pub_time"])
    pub_time = _fmt_iso(pub_dt)
    title = clean_jin10_headline(raw_title) or raw_title.strip()
    cleaned_content = clean_jin10_headline(raw_content) or raw_content.strip()
    normalized_title = _normalize_text(title)
    normalized_body = _normalize_text(cleaned_content)
    body_fingerprint = sha256_text(normalized_body or normalized_title)
    explicit_entities = raw.get("entities") or []
    if isinstance(explicit_entities, str):
        explicit_entities = [explicit_entities]
    text_for_entities = " ".join(
        part for part in (raw_title, title, raw_content, cleaned_content) if part
    )
    countries = _extract_countries(text_for_entities, explicit_entities)
    indicators = _extract_indicators(text_for_entities, explicit_entities)
    subjects = _extract_subjects(text_for_entities, explicit_entities)
    actions = _extract_actions(text_for_entities)
    is_revision = _extract_revision(text_for_entities, raw)
    value_set = _extract_values(text_for_entities)
    explicit_event_type = str(raw.get("event_type") or "").strip().lower()
    if explicit_event_type:
        event_type = explicit_event_type
    elif indicators:
        event_type = "macro_data_revision" if is_revision else "macro_data"
    elif actions:
        event_type = "action:" + "+".join(actions)
    else:
        event_type = "news"
    if is_revision and event_type == "macro_data":
        event_type = "macro_data_revision"
    entities: set[str] = set(subjects) | set(countries) | set(indicators)
    canonical_input = canonical_json(
        {
            "source": source,
            "source_record_id": source_record_id,
            "pub_time": pub_time,
            "title": raw_title,
            "content": raw_content,
            "url": raw_url,
            "entities": list(explicit_entities) if isinstance(explicit_entities, list) else [],
            "event_type": explicit_event_type,
            "is_revision": is_revision,
        }
    )
    return _Record(
        source=source,
        source_record_id=source_record_id,
        record_key=record_key,
        pub_time=pub_time,
        pub_ts=pub_dt.timestamp(),
        title=title,
        content=cleaned_content,
        raw_url=raw_url,
        normalized_url=normalized_url,
        cleaned_text=cleaned_content or title,
        normalized_title=normalized_title,
        normalized_body=normalized_body,
        body_fingerprint=body_fingerprint,
        entities=tuple(sorted(entities)),
        countries=countries,
        indicators=indicators,
        subjects=subjects,
        actions=actions,
        value_set=value_set,
        is_revision=is_revision,
        event_type=event_type,
        explicit_event_type=explicit_event_type,
        canonical_input=canonical_input,
    )


def _is_macro(record: _Record) -> bool:
    return bool(record.indicators) or record.event_type.startswith("macro_data")


def _hard_conflict(
    a: _Record,
    b: _Record,
    *,
    window_seconds: float,
    forced_splits: set[tuple[str, str]],
) -> bool:
    if (a.record_key, b.record_key) in forced_splits or (
        b.record_key,
        a.record_key,
    ) in forced_splits:
        return True
    if abs(a.pub_ts - b.pub_ts) > window_seconds:
        return True
    if a.event_type != b.event_type:
        return True
    if a.is_revision != b.is_revision:
        return True
    if _is_macro(a) or _is_macro(b):
        # C-NEG-1：不同国家同名宏观指标拒并（低置信度/缺国家也不并）。
        if a.indicators != b.indicators or not a.indicators:
            return True
        if a.countries != b.countries or not a.countries:
            return True
        # C-NEG-2：同一指标初值 vs 修订值拒并（值域不一致也不并）。
        if a.value_set != b.value_set:
            return True
    else:
        # C-NEG-3：不同主体同类动作拒并；主体缺失时仅接受完全同名才并。
        if a.subjects and b.subjects and not (set(a.subjects) & set(b.subjects)):
            return True
        if (not a.subjects or not b.subjects) and a.normalized_title != b.normalized_title:
            return True
        if a.value_set and b.value_set and set(a.value_set).isdisjoint(b.value_set):
            return True
    return False


def _can_merge(
    a: _Record,
    b: _Record,
    *,
    window_seconds: float,
    forced_splits: set[tuple[str, str]],
) -> bool:
    if _hard_conflict(
        a, b, window_seconds=window_seconds, forced_splits=forced_splits
    ):
        return False
    if a.normalized_url and a.normalized_url == b.normalized_url:
        return True
    if a.normalized_title and a.normalized_title == b.normalized_title:
        return True
    if a.body_fingerprint == b.body_fingerprint:
        return True
    sim_title = _similarity(a.normalized_title, b.normalized_title)
    sim_body = _similarity(a.normalized_body, b.normalized_body)
    return max(sim_title, sim_body) >= SIMILARITY_THRESHOLD


def _primary_key(members: list[_Record]) -> str:
    priority = {"jin10_mcp": 0, "jin10": 1, "cls": 2, "wscn": 3, "glh": 4}
    ordered = sorted(
        members,
        key=lambda m: (
            priority.get(m.source, 9),
            m.pub_ts,
            m.record_key,
        ),
    )
    return ordered[0].record_key


def cluster_records(
    records: Iterable[dict[str, Any]],
    *,
    window_minutes: int = DEFAULT_WINDOW_MINUTES,
    forced_splits: Iterable[tuple[str, str]] = (),
) -> dict[str, Any]:
    """确定性聚簇：同输入（含打乱顺序）输出 0-bit 一致。"""
    window_seconds = float(window_minutes) * 60.0
    split_set = {tuple(sorted((str(a), str(b)))) for a, b in forced_splits}
    dedup: dict[str, _Record] = {}
    for raw in records:
        rec = _prepare_record(raw)
        if rec.record_key in dedup:
            if dedup[rec.record_key].canonical_input != rec.canonical_input:
                raise ValueError(f"重复 source_record 键内容冲突: {rec.record_key}")
            continue
        dedup[rec.record_key] = rec
    ordered = sorted(dedup.values(), key=lambda r: (r.pub_ts, r.record_key))
    parent = {rec.record_key: rec.record_key for rec in ordered}
    groups_by_root: dict[str, list[_Record]] = {
        rec.record_key: [rec] for rec in ordered
    }

    def find(x: str) -> str:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: str, b: str) -> bool:
        ra, rb = find(a), find(b)
        if ra == rb:
            return True
        members_a = groups_by_root[ra]
        members_b = groups_by_root[rb]
        combined = members_a + members_b
        if max(m.pub_ts for m in combined) - min(m.pub_ts for m in combined) > window_seconds:
            return False
        for left in members_a:
            for right in members_b:
                if _hard_conflict(
                    left,
                    right,
                    window_seconds=window_seconds,
                    forced_splits=split_set,
                ):
                    return False
        new_root = ra if ra < rb else rb
        old_root = rb if new_root == ra else ra
        parent[old_root] = new_root
        groups_by_root.pop(ra, None)
        groups_by_root.pop(rb, None)
        groups_by_root[new_root] = sorted(
            combined, key=lambda r: (r.pub_ts, r.record_key)
        )
        return True

    n = len(ordered)
    for i in range(n):
        a = ordered[i]
        for j in range(i + 1, n):
            b = ordered[j]
            if b.pub_ts - a.pub_ts > window_seconds:
                break
            if _can_merge(a, b, window_seconds=window_seconds, forced_splits=split_set):
                union(a.record_key, b.record_key)

    groups: dict[str, list[_Record]] = {}
    for rec in ordered:
        root = find(rec.record_key)
        groups.setdefault(root, []).append(rec)

    cluster_entries: list[dict[str, Any]] = []
    for members in groups.values():
        members_sorted = sorted(members, key=lambda r: (r.pub_ts, r.record_key))
        member_keys = [m.record_key for m in members_sorted]
        cluster_id = "cl_" + sha256_text(canonical_json(member_keys))
        member_summaries = [m.to_member() for m in members_sorted]
        event_types = sorted({m.event_type for m in members_sorted})
        event_type = event_types[0] if len(event_types) == 1 else "+".join(event_types)
        entities = sorted({e for m in members_sorted for e in m.entities})
        sources = sorted({m.source for m in members_sorted})
        canonical = {
            "cluster_id": cluster_id,
            "event_type": event_type,
            "first_pub_time": member_summaries[0]["pub_time"],
            "last_pub_time": member_summaries[-1]["pub_time"],
            "member_count": len(members_sorted),
            "member_keys": member_keys,
            "members": member_summaries,
            "entities": entities,
            "sources": sources,
            "primary_record_key": _primary_key(members_sorted),
        }
        entry = dict(canonical)
        entry["canonical_json"] = canonical_json(canonical)
        cluster_entries.append(entry)

    cluster_entries.sort(key=lambda c: (c["first_pub_time"], c["cluster_id"]))
    source_to_cluster: dict[str, str] = {}
    cluster_to_sources: dict[str, list[str]] = {}
    for entry in cluster_entries:
        keys = list(entry["member_keys"])
        cluster_to_sources[entry["cluster_id"]] = keys
        for key in keys:
            source_to_cluster[key] = entry["cluster_id"]
    canonical_digest = sha256_text(
        canonical_json([entry["canonical_json"] for entry in cluster_entries])
    )
    return {
        "window_minutes": int(window_minutes),
        "clusters": cluster_entries,
        "source_to_cluster": dict(sorted(source_to_cluster.items())),
        "cluster_to_sources": dict(sorted(cluster_to_sources.items())),
        "canonical_digest": canonical_digest,
    }


def recluster_after_split(
    records: Iterable[dict[str, Any]],
    result: dict[str, Any],
    record_key: str,
    *,
    window_minutes: int = DEFAULT_WINDOW_MINUTES,
) -> dict[str, Any]:
    """事后拆分：把指定记录从当前簇中拆出，保留其余簇内关系可确定复算。"""
    records_list = list(records)
    target_key = str(record_key)
    current_cluster = (result.get("source_to_cluster") or {}).get(target_key)
    if not current_cluster:
        raise ValueError(f"记录不在任何簇中: {target_key}")
    members = (result.get("cluster_to_sources") or {}).get(current_cluster) or []
    forced: list[tuple[str, str]] = []
    for other in members:
        if other != target_key:
            forced.append(tuple(sorted((target_key, str(other)))))
    return cluster_records(
        records_list,
        window_minutes=window_minutes,
        forced_splits=forced,
    )


def record_key_for(source: str, source_record_id: str) -> str:
    return f"{source or 'jin10_mcp'}:{source_record_id}"
