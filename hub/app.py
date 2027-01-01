"""claude-office 허브: 수집기가 보낸 Claude 세션 상태를 모아 사무실 화면과 관리 화면에 실시간으로 뿌린다.

- 상태(세션 목록)는 메모리에만 둔다. 수집기가 1~10초마다 통째로 다시 보낸다.
- 설정(캐릭터·배정 규칙·방·도구 매핑)과 캐릭터 이미지는 OFFICE_DATA(도커는 /data 볼륨, 직접 실행은 저장소의 data/)에 둔다.
- OFFICE_TOKEN 을 정하면 쓰기(수집기 전송·설정 저장·이미지 올리기/지우기)에 그 토큰이 필요하다.
  보기(사무실 화면·상태·설정 읽기)는 열려 있다. 비우면 인증 없이 동작한다 — 믿을 수 있는 네트워크에서만 쓴다.
- 설정은 환경변수로 받고, 직접 실행하면 저장소 루트의 .env 도 읽는다(이미 있는 환경변수는 덮지 않는다).
"""
from __future__ import annotations

import asyncio
import gzip
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import signal
import socket
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal


def _early_log() -> None:
    """--log 가 있으면 다른 모듈을 읽기 전에 출력을 그 파일로 돌린다.

    창 없는 pythonw(Windows 작업 스케줄러)로 뜨면 시작 중 오류가 어디에도 남지 않아서,
    import·설정 읽기에서 죽어도 원인이 로그에 남도록 맨 먼저 한다."""
    if "--log" not in sys.argv[:-1]:
        if sys.stdout is None:
            sys.stdout = sys.stderr = open(os.devnull, "w")
        return
    path = sys.argv[sys.argv.index("--log") + 1]
    try:
        if os.path.getsize(path) > 1024 * 1024:   # 1MB 넘으면 비우고 시작
            open(path, "w").close()
    except OSError:
        pass
    sys.stdout = sys.stderr = open(path, "a", encoding="utf-8", buffering=1)
    print(time.strftime("%Y-%m-%d %H:%M:%S"), "허브 시작", sys.executable, flush=True)


if __name__ == "__main__":
    _early_log()

from fastapi import Depends, FastAPI, HTTPException, Request  # noqa: E402
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response, StreamingResponse  # noqa: E402
from fastapi.staticfiles import StaticFiles  # noqa: E402
from pydantic import BaseModel, Field, field_validator  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent))   # 시험·도구가 app.py 를 경로로 읽어도 옆 모듈을 찾게
import atlas as atlas_mod  # noqa: E402
import tgbridge  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent   # 저장소 루트(도커 안에서는 / 이라 data 가 /data 가 된다)


def _load_env(path: Path) -> None:
    if not path.is_file():
        return
    # Windows 기본 인코딩(cp949)으로 읽으면 한글 주석에서 죽는다 — 늘 UTF-8(메모장 BOM 포함)
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


_load_env(ROOT / ".env")
DATA = Path(os.environ.get("OFFICE_DATA") or ROOT / "data")
TOKEN = os.environ.get("OFFICE_TOKEN", "").strip()
# 정하면 보기(사무실 화면·관리 화면·상태·설정·요약·다시보기)에도 토큰이 필요하다. 브라우저는 처음 한 번 넣으면 쿠키로 기억한다.
# 쓰기 토큰(OFFICE_TOKEN)으로도 볼 수 있다. 비우면 예전처럼 보기는 열려 있다(믿을 수 있는 네트워크에서만)
READ_TOKEN = os.environ.get("OFFICE_READ_TOKEN", "").strip()
VIEW_COOKIE = "office_view"
ASSETS = DATA / "assets"
CONFIG_PATH = DATA / "config.json"
STATIC = Path(__file__).parent / "static"
# 저장소에 함께 들어 있는 기본 캐릭터 이미지(3D 캐릭터 서 있기·걷기, WebP). 읽기만 하고 data/assets 로 옮기지 않는다.
# /assets/<이름> 은 data/assets 에 없으면 여기서 찾는다. 이름 규칙(16자리 해시)은 올린 이미지와 같다
DEFAULTS = Path(__file__).parent / "defaults"
try:
    DEFAULT_LOOKS: dict = json.loads((DEFAULTS / "characters.json").read_text(encoding="utf-8"))
except (OSError, ValueError):
    DEFAULT_LOOKS = {}
HOST_STALE_SEC = 30  # 이 시간 동안 소식이 없으면 그 수집기는 끊긴 것으로 본다
# 끊긴(떠남을 알리지 않은) 수집기의 세션을 흐리게 남겨 두는 시간. 메모리 압박으로 허브·수집기가 잠깐 멈출 때 화면이 통째로 비지 않게
HOST_HOLD_SEC = 300
HOST_FORGET_SEC = 24 * 3600   # 이만큼 소식이 없으면 그 컴퓨터를 아예 잊는다(로비·설정 점검표에서 빠짐)
MAX_ASSET_BYTES = 2 * 1024 * 1024
MAX_MESSAGE = 4000
OUTBOX_TTL_SEC = 60
WAIT_MAX_SEC = 25   # /api/outbox/wait 롱폴링 최대 대기
GRACEFUL_SEC = 3    # 종료 때 열린 연결(SSE·롱폴링)을 기다리는 최대 시간

ROOM_IDS = ("library", "dev", "server", "search", "meeting", "mydesk", "lounge")

LOOK_VERSION = 2   # hub/defaults 의 기본 캐릭터 그림 묶음. 바꾸면 예전 설정에 한 번 다시 채운다(2: 상태별 모습 추가)


def _char(cid: str, name: str, emoji: str, color: str, in_pool: bool) -> dict:
    look = DEFAULT_LOOKS.get(cid, {})
    return {"id": cid, "name": name, "emoji": emoji, "image": look.get("image", ""), "color": color,
            "inPool": in_pool, "states": _default_states(look), "walk": look.get("walk", {})}


def _default_states(look: dict) -> dict:
    return {st: {"emoji": "", "image": img} for st, img in (look.get("states") or {}).items() if img}


DEFAULT_CONFIG: dict = {
    "characters": [
        _char(c, n, e, col, True)
        for c, n, e, col in [
            ("fox", "여우", "🦊", "#d95926"),
            ("cat", "고양이", "🐱", "#fbbf24"),
            ("bear", "곰", "🐻", "#a16207"),
            ("panda", "판다", "🐼", "#94a3b8"),
            ("penguin", "펭귄", "🐧", "#38bdf8"),
            ("owl", "부엉이", "🦉", "#a78bfa"),
            ("frog", "개구리", "🐸", "#34d399"),
            ("tiger", "호랑이", "🐯", "#f59e0b"),
            ("rabbit", "토끼", "🐰", "#f9a8d4"),
            ("robot", "로봇", "🤖", "#2a78d6"),
            ("koala", "코알라", "🐨", "#64748b"),
            ("monkey", "원숭이", "🐵", "#b45309"),
        ]
    ]
    + [_char("chick", "병아리", "🐥", "#fde047", False), _char("me", "나", "🧑‍💻", "#d97757", False)],
    "subagentCharacter": "chick",
    "assignments": [],
    "rooms": [
        {"id": "library", "name": "자료실", "emoji": "📚", "desc": "파일 읽기 · 검색"},
        {"id": "dev", "name": "개발실", "emoji": "💻", "desc": "코드 작성 · 수정"},
        {"id": "server", "name": "서버실", "emoji": "🗄️", "desc": "명령 실행 · git"},
        {"id": "search", "name": "정보검색실", "emoji": "🌐", "desc": "웹 · 외부 도구"},
        {"id": "meeting", "name": "회의실", "emoji": "🗣️", "desc": "계획 · 할 일 · 스킬"},
        {"id": "mydesk", "name": "내 자리", "emoji": "🙋", "desc": "질문 · 에이전트 호출"},
        {"id": "lounge", "name": "라운지", "emoji": "☕", "desc": "쉬는 중"},
    ],
    "toolRooms": [
        {"pattern": p, "room": r}
        for r, ps in [
            ("library", ["Read", "Grep", "Glob", "LS", "NotebookRead", "ToolSearch"]),
            ("dev", ["Edit", "Write", "MultiEdit", "NotebookEdit"]),
            ("server", ["Bash", "BashOutput", "KillShell", "Monitor", "TaskStop"]),
            ("search", ["WebFetch", "WebSearch", "Artifact*", "mcp__*"]),
            ("meeting", ["TodoWrite", "Task*", "Skill", "EnterPlanMode", "ExitPlanMode", "Workflow", "Cron*"]),
            ("mydesk", ["AskUserQuestion", "Agent", "SendMessage", "ListAgents"]),
        ]
        for p in ps
    ],
    "defaultRoom": "dev",
    "speech": True,      # 말풍선에 Claude 마지막 답변 앞 80자. 끄면 수집기가 30초 안에 보내지 않는다
    "messaging": False,  # 대시보드에서 세션으로 메시지 보내기. OFFICE_TOKEN 이 있어야 켜진다
    "approvals": False,  # 대시보드에서 권한 요청 허용·거절. OFFICE_TOKEN + 그 컴퓨터의 승인 훅이 있어야 동작
    "meName": "나",
    "meCharacter": "me",   # 내 자리에 앉은 '나'의 캐릭터. 비면 🧑‍💻
    "language": "auto",    # 화면 언어: auto(브라우저 언어) · ko · en
    "rev": 0,              # 설정 판 번호(저장할 때마다 1 씩)
    "accountNames": {},    # Claude 계정 id(수집기가 보낸 해시) → 화면에 보일 별명
    "outside": True,       # 바깥 풍경
    "weather": True,       # 날씨(브라우저 위치 권한이 있을 때만)
    "lookVersion": LOOK_VERSION,   # 기본 캐릭터 그림 묶음 번호. 새 설정은 이미 받은 상태
    # 텔레그램(봇 토큰은 .env OFFICE_TELEGRAM_TOKEN): 알릴 일, 완료 알림 기준 초, 내용 수준, 붙인 세션의 답, 승인 단추
    "telegram": {"notify": ["approval", "done"], "doneSec": 60, "detail": "basic", "replies": True, "replyStyle": "line", "approvals": False, "digestMin": 0,
                 "quietFrom": "", "quietTo": "", "quietKeep": ["approval"]},
}


# ---------- 설정 ----------

class StateLook(BaseModel):
    emoji: str = Field("", max_length=16)
    image: str = Field("", max_length=64)


class Character(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,31}$")
    name: str = Field(min_length=1, max_length=24)
    emoji: str = Field("", max_length=16)
    image: str = Field("", max_length=64)
    color: str = Field("#94a3b8", pattern=r"^#[0-9a-fA-F]{6}$")
    inPool: bool = True
    pixel: bool = False  # 픽셀아트 이미지면 확대할 때 뭉개지지 않게 그린다
    # 상태별 모습(working·thinking·stalled·idle). 비면 기본 모습을 쓴다.
    states: dict[Literal["working", "thinking", "stalled", "idle"], StateLook] = {}
    # 걸을 때 번갈아 보이는 이미지. 카메라가 고정 쿼터뷰라 걷는 방향은 화면 대각선 4개뿐이다:
    # front = 화면 왼쪽 아래(↙)를 보고 걷는 앞모습, back = 오른쪽 위(↗)를 보고 걷는 뒷모습.
    # ↘·↖ 는 화면에서 좌우를 뒤집어 그린다. 비면 걸을 때도 기본·상태 모습을 쓴다.
    walk: dict[Literal["front", "back"], list[Annotated[str, Field(max_length=64)]]] = {}

    @field_validator("walk")
    @classmethod
    def _walk_frames(cls, v: dict) -> dict:
        for frames in v.values():
            if len(frames) > 4:
                raise ValueError("걷기 이미지는 방향마다 4장까지다")
        return {k: [f for f in frames if f] for k, frames in v.items()}

    def images(self) -> list[str]:
        """이 캐릭터가 쓰는 이미지 전부(빈 값 포함)."""
        return [self.image, *(s.image for s in self.states.values()), *(f for fr in self.walk.values() for f in fr)]


class Assignment(BaseModel):
    match: Literal["project", "session", "agentType", "host"]
    value: str = Field(min_length=1, max_length=80)
    character: str


RoomId = Literal["library", "dev", "server", "search", "meeting", "mydesk", "lounge"]
WorkRoomId = Literal["library", "dev", "server", "search", "meeting", "mydesk"]


class Room(BaseModel):
    id: RoomId
    name: str = Field(min_length=1, max_length=12)
    emoji: str = Field("", max_length=16)
    desc: str = Field("", max_length=40)


class ToolRoom(BaseModel):
    pattern: str = Field(min_length=1, max_length=64)
    room: WorkRoomId


class TelegramCfg(BaseModel):
    """텔레그램 알림·대화 설정(봇 토큰·연결된 채팅은 여기 두지 않는다 — .env 와 data/telegram.json)."""
    notify: list[Literal["approval", "done", "stalled"]] = ["approval", "done"]
    doneSec: int = Field(60, ge=0, le=6 * 3600)   # 이보다 오래 일한 턴이 끝났을 때만 '완료' 알림
    # 알림 모으기(분, 0 = 바로 보냄): 완료·막힘 알림을 이 주기마다 요약 한 건으로. 승인 대기는 늘 바로 보낸다
    digestMin: int = Field(0, ge=0, le=24 * 60)
    detail: Literal["basic", "minimal"] = "basic"   # minimal: 무슨 일·어느 층만(제목·도구·말풍선 빼고)
    replies: bool = True     # 붙인 세션의 답을 텔레그램으로
    replyStyle: Literal["line", "full"] = "line"   # line: 한 줄(첫 문장, 전체는 /more) · full: 답 전체
    approvals: bool = False  # 텔레그램 알림에 허용·거절 단추(관리 화면 '대시보드에서 승인'도 켜져 있어야)
    # 방해 금지 시간(허브 컴퓨터 시각, "HH:MM", 둘 다 있고 다를 때만). 그동안은 quietKeep 의 알림만 보낸다(붙인 세션의 답은 늘 보냄)
    quietFrom: str = Field("", pattern=r"^([01]\d|2[0-3]):[0-5]\d$|^$")
    quietTo: str = Field("", pattern=r"^([01]\d|2[0-3]):[0-5]\d$|^$")
    quietKeep: list[Literal["approval", "done", "stalled"]] = ["approval"]


class Config(BaseModel):
    characters: list[Character] = Field(min_length=1, max_length=200)
    subagentCharacter: str = ""
    assignments: list[Assignment] = Field(default=[], max_length=500)
    rooms: list[Room]
    toolRooms: list[ToolRoom] = Field(default=[], max_length=300)
    defaultRoom: WorkRoomId = "dev"
    speech: bool = True
    messaging: bool = False
    approvals: bool = False
    meName: str = Field("나", min_length=1, max_length=12)
    meCharacter: str = ""
    language: Literal["auto", "ko", "en"] = "auto"   # 화면 언어. auto 는 보는 브라우저의 언어(한국어면 한국어, 아니면 영어)
    rev: int = 0   # 설정 판 번호. 저장할 때 받은 판이 지금 판과 다르면(그사이 다른 곳에서 저장) 409
    accountNames: dict[Annotated[str, Field(pattern=r"^[0-9a-f]{6,16}$")], Annotated[str, Field(max_length=24)]] = Field(default={}, max_length=50)
    outside: bool = True    # 뒤쪽 통유리 너머 바깥 풍경(끄면 젖빛 유리)
    weather: bool = True    # 보는 브라우저에 위치 권한이 있을 때만 그곳 날씨를 풍경·시계에
    lookVersion: int = LOOK_VERSION   # 기본 캐릭터 그림을 몇 번째 묶음까지 받았나(load_config 의 한 번 채우기용)
    telegram: TelegramCfg = TelegramCfg()

    def check(self) -> None:
        ids = [c.id for c in self.characters]
        if len(ids) != len(set(ids)):
            raise ValueError("캐릭터 id가 겹친다")
        known = set(ids)
        for label, cid in (("서브에이전트", self.subagentCharacter), ("내 자리", self.meCharacter)):
            if cid and cid not in known:
                raise ValueError(f"{label} 캐릭터 {cid} 가 없다")
        for a in self.assignments:
            if a.character not in known:
                raise ValueError(f"배정 규칙의 캐릭터 {a.character} 가 없다")
        if sorted(r.id for r in self.rooms) != sorted(ROOM_IDS):
            raise ValueError("방 7개(" + "·".join(ROOM_IDS) + ")가 모두 있어야 한다")
        for c in self.characters:
            for img in c.images():
                if img and not asset_path(img):
                    raise ValueError(f"이미지 {img} 가 없다")


def asset_path(name: str) -> Path | None:
    """올린 이미지(data/assets) 먼저, 없으면 함께 들어 있는 기본 이미지. 이름 규칙에 안 맞으면 None."""
    if not re.fullmatch(r"[0-9a-f]{16}\.(png|jpg|gif|webp)", name):
        return None
    for d in (ASSETS, DEFAULTS):
        if (d / name).is_file():
            return d / name
    return None


def default_config() -> dict:
    return json.loads(json.dumps(DEFAULT_CONFIG))


def load_config() -> dict:
    cfg = default_config()
    if CONFIG_PATH.is_file():
        try:
            saved = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if not isinstance(saved, dict):
                raise ValueError("설정이 객체가 아니다")
        except (ValueError, OSError) as e:
            # 깨진 설정은 옆에 보관하고 기본값으로 띄운다. 자동으로 덮어쓰지 않는다(저장하면 그때 새로 쓴다)
            broken = CONFIG_PATH.with_name(f"config.json.broken-{time.strftime('%Y%m%d-%H%M%S')}")
            try:
                CONFIG_PATH.replace(broken)
                print(f"[hub] 설정 파일을 읽지 못해 {broken.name} 로 옮기고 기본값으로 시작한다: {e}", file=sys.stderr, flush=True)
            except OSError:
                pass
            return cfg
        # 방 구성이 바뀐 옛 설정이면 방·도구 매핑만 기본값으로 바꾸고 캐릭터·규칙은 살린다
        if sorted(r.get("id") for r in saved.get("rooms", [])) != sorted(ROOM_IDS):
            for k in ("rooms", "toolRooms", "defaultRoom"):
                saved.pop(k, None)
        cfg.update(saved)
        if saved.get("lookVersion", 0) < LOOK_VERSION and fill_default_looks(cfg):
            save_config(cfg)
    return cfg


def fill_default_looks(cfg: dict) -> bool:
    """기본 캐릭터 그림이 나오기 전에 저장된 설정에 한 번만 그림을 채운다. 바꾼 게 있으면 True.

    기본 id(fox·cat…)인데 그림도 걷기 그림도 없는 캐릭터에만 채운다(사용자가 고른 이미지는 그대로).
    상태별 모습(고민·막힘·휴식)은 그 캐릭터의 상태별 모습이 다 비어 있을 때만 채운다.
    '나' 캐릭터(me)가 없으면 더하고, '나'를 아직 고르지 않았으면 그걸로 정한다.
    lookVersion 을 올려 두므로 그 뒤에 이미지를 빼도 다시 채우지 않는다."""
    cfg["lookVersion"] = LOOK_VERSION
    chars = cfg.get("characters", [])
    for c in chars:
        look = DEFAULT_LOOKS.get(c.get("id"))
        if look and not c.get("image") and not any(c.get("walk", {}).values()):
            c["image"], c["walk"] = look.get("image", ""), look.get("walk", {})
        if look and look.get("states") and not any(v.get("image") or v.get("emoji") for v in (c.get("states") or {}).values()):
            c["states"] = _default_states(look)
    if "me" in DEFAULT_LOOKS and not any(c.get("id") == "me" for c in chars):
        chars.append(_char("me", "나", "🧑‍💻", "#d97757", False))
        if not cfg.get("meCharacter"):
            cfg["meCharacter"] = "me"
    return True


def save_config(cfg: dict) -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    tmp = CONFIG_PATH.with_suffix(".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(json.dumps(cfg, ensure_ascii=False, indent=1))
        f.flush()
        os.fsync(f.fileno())   # 전원이 나가도 반쯤 쓴 파일로 바꾸지 않게
    tmp.replace(CONFIG_PATH)


# ---------- 실시간 상태 ----------

class Hub:
    def __init__(self) -> None:
        self.hosts: dict[str, dict] = {}  # host -> {"receivedAt", "agents"}
        self.config = load_config()
        self.version = 0
        self.changed = asyncio.Condition()
        self.outbox: list[dict] = []   # 대시보드 → 세션 메시지(최근 것만, 메모리에만)
        self.queued = asyncio.Condition()   # 새 메시지가 큐에 들어오면 롱폴링 중인 수집기를 깨운다
        self.approvals: dict[str, dict] = {}   # 승인 요청 id -> 요청(메모리에만)
        self.decided = asyncio.Condition()       # 결정이 나면 기다리는 승인 훅을 깨운다
        self.closing = False   # 종료 신호를 받았다 — 열린 SSE·롱폴링을 바로 끝낸다
        self.conflicts: dict[str, float] = {}   # 호스트 이름 → 다른 컴퓨터가 같은 이름으로 보내려 한 마지막 시각
        self.progress: dict[str, list] = {}     # 호스트 이름 → 그 컴퓨터의 프로젝트 일정(파일에도 남긴다)

    def plan(self) -> list:
        """프로젝트마다 한 줄. 여러 컴퓨터가 같은 프로젝트를 보냈으면 가장 최근에 고친 것. 진척률은 완료한 마일스톤 / 전체."""
        best: dict[str, dict] = {}
        for host, rows in sorted(self.progress.items()):
            for r in rows:
                if r["project"] not in best or r["ts"] > best[r["project"]]["ts"]:
                    done = sum(m["st"] == "completed" for m in r["ms"])
                    best[r["project"]] = {**r, "host": host, "done": done, "total": len(r["ms"]), "pct": round(100 * done / len(r["ms"]))}
        return sorted(best.values(), key=lambda r: r["project"].lower())

    @staticmethod
    def online(h: dict, now: float) -> bool:
        # 수집기가 '떠남'을 알렸으면(정상 종료) 바로 끊김, 아니면 마지막 소식 뒤 HOST_STALE_SEC 기준
        return not h.get("offline") and now - h["receivedAt"] < HOST_STALE_SEC

    @classmethod
    def state(cls, h: dict, now: float) -> str:
        """on: 살아 있음, held: 소식이 끊겼지만 세션을 흐리게 남겨 둠, off: 떠났거나 너무 오래 끊김."""
        if cls.online(h, now):
            return "on"
        return "held" if not h.get("offline") and now - h["receivedAt"] < HOST_HOLD_SEC else "off"

    def messaging_ready(self) -> bool:
        return bool(TOKEN) and bool(self.config.get("messaging"))

    def snapshot(self) -> dict:
        now = time.time()
        hosts, agents = [], []
        for name, h in sorted(self.hosts.items()):
            age = now - h["receivedAt"]
            on = self.online(h, now)
            hosts.append({"host": name, "age": round(age, 1), "online": on,
                          "count": len(h["agents"]), **h.get("meta", {}),
                          **({"conflict": True} if now - self.conflicts.get(name, 0) < 120 else {})})
            st = self.state(h, now)
            if st != "off":
                agents.extend({**a, "host": name, **({"hostStale": True} if st == "held" else {})} for a in h["agents"])
        msgs = [{k: m[k] for k in ("id", "host", "session", "status", "error", "createdAt", "preview")}
                for m in self.outbox[-20:]]
        # 기다리는 승인 요청. 명령 미리보기는 토큰이 있어야 따로 받는다(읽기는 누구나 하므로)
        appr = [{k: x[k] for k in ("id", "host", "session", "tool", "createdAt", "status")}
                for x in self.approvals.values() if x["status"] == "pending"]
        return {"version": self.version, "now": now, "hosts": hosts, "agents": agents,
                "config": self.config, "messaging": {"ready": self.messaging_ready(), "auth": bool(TOKEN)},
                "messages": msgs, "approvals": appr,
                "approvalsReady": bool(TOKEN) and bool(self.config.get("approvals")),
                "telegram": tg.snapshot(), "progress": self.plan(), "atlas": atlas.snapshot(agents)}

    async def close(self) -> None:
        """종료가 시작되면 기다리는 SSE·롱폴링을 모두 깨워 바로 끝나게 한다."""
        self.closing = True
        for cond in (self.changed, self.queued, self.decided):
            async with cond:
                cond.notify_all()

    async def bump(self) -> None:
        async with self.changed:
            self.version += 1
            self.changed.notify_all()


hub = Hub()


# ---------- 하루·주간 요약 ----------
# 수집기가 보낸 세션마다 앞 값과의 차(도구 호출·바꾼 줄·출력 토큰)와, 쉬지 않은 시간을 날짜(이 컴퓨터 시간대)·프로젝트별로 쌓는다.
# 세션을 처음 볼 때는 차가 없으니 0 부터 센다(허브를 다시 띄워도 앞 값을 파일에 남겨 이어 센다).
STATS_PATH = DATA / "stats.json"
STATS_KEEP_DAYS = 120
STATS_GAP_SEC = 30         # 두 소식 사이가 이보다 길면(수집기 끊김) 그 사이는 활동으로 치지 않는다
# 활동 시간에 치는 상태. 백그라운드 작업을 기다리는 'waiting'(최대 6시간)은 사람도 Claude 도 일하지 않으니 뺀다
ACTIVE_KINDS = {"working", "shell", "thinking", "approval"}


class Stats:
    def __init__(self) -> None:
        try:
            raw = json.loads(STATS_PATH.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raw = {}
        self.days: dict = raw.get("days", {}) if isinstance(raw.get("days"), dict) else {}
        self.prev: dict = raw.get("prev", {}) if isinstance(raw.get("prev"), dict) else {}
        self.dirty = False

    @staticmethod
    def _num(v) -> int:
        return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 else 0

    def observe(self, host: str, agents: list, now: float | None = None, work=None) -> None:
        """work: 세션 → 작업 종류(분류 모듈). 주면 프로젝트의 활동 시간을 그때 일하던 세션들의 작업 종류에도 나눠 적는다."""
        now = time.time() if now is None else now
        day = self.days.setdefault(time.strftime("%Y-%m-%d", time.localtime(now)), {})
        rows = []
        for a in agents:
            if not isinstance(a, dict) or not isinstance(a.get("id"), str):
                continue
            proj = str(a.get("project") or a.get("name") or "?")[:80]
            rows.append((f"{host}/{a['id']}", proj, a))
            for sub in a.get("subagents") or []:   # 서브에이전트는 따로 센다(도구 호출이 그쪽 기록에 있다)
                if isinstance(sub, dict) and isinstance(sub.get("id"), str):
                    rows.append((f"{host}/{a['id']}/{sub['id']}", proj, {**sub, "kind": "working" if sub.get("tool") else "thinking"}))
        for key, proj, a in rows:
            ln = a.get("lines") if isinstance(a.get("lines"), list) else []
            cur = {"t": self._num(a.get("tools")), "a": self._num(ln[0] if ln else 0), "d": self._num(ln[1] if len(ln) > 1 else 0),
                   "o": self._num(a.get("outTokens")), "ts": now}
            p = self.prev.get(key)
            row = day.setdefault(proj, {"active": 0, "tools": 0, "add": 0, "del": 0, "out": 0, "sessions": []})
            if p:
                for k, field in (("t", "tools"), ("a", "add"), ("d", "del"), ("o", "out")):
                    if cur[k] > p.get(k, 0):
                        row[field] += cur[k] - p.get(k, 0)
            sid = hashlib.sha1(key.encode()).hexdigest()[:8]
            if "/" not in key.split("/", 1)[1] and sid not in row["sessions"]:   # 세션 수는 본 세션만(서브에이전트 빼고)
                row["sessions"].append(sid)
            self.prev[key] = cur
        # 활동 시간 = 그 프로젝트에서 누구든 일하던 실제 경과 시간(세션·서브에이전트가 겹쳐도 한 번만). 컴퓨터별로 재고 더한다
        busy: dict[str, set] = {}   # 지금 일하는 프로젝트 → 그 세션들의 작업 종류
        for a in agents:
            if isinstance(a, dict) and a.get("kind") in ACTIVE_KINDS:
                busy.setdefault(str(a.get("project") or a.get("name") or "?")[:80], set()).update([work(a)] if work else [])
        for proj in {r[1] for r in rows}:
            pk = f"{host}#project:{proj}"
            p = self.prev.get(pk)
            if p and proj in busy and p.get("busy"):
                gap = now - p.get("ts", now)
                if 0 < gap <= STATS_GAP_SEC:
                    row = day.setdefault(proj, {"active": 0, "tools": 0, "add": 0, "del": 0, "out": 0, "sessions": []})
                    row["active"] = round(row["active"] + gap, 1)
                    if busy[proj]:   # 한 프로젝트에서 종류가 다른 세션이 함께 일하면 종류마다 그 시간을 적는다
                        by = row.setdefault("work", {})
                        for k in busy[proj]:
                            by[k] = round(by.get(k, 0) + gap, 1)
            self.prev[pk] = {"ts": now, "busy": proj in busy}
        self.dirty = True

    def flush(self, now: float | None = None) -> None:
        if not self.dirty:
            return
        now = time.time() if now is None else now
        cut = time.strftime("%Y-%m-%d", time.localtime(now - STATS_KEEP_DAYS * 86400))
        self.days = {d: v for d, v in self.days.items() if d >= cut}
        self.prev = {k: v for k, v in self.prev.items() if now - v.get("ts", 0) < 86400}   # 하루 넘게 안 본 세션은 잊는다
        DATA.mkdir(parents=True, exist_ok=True)
        tmp = STATS_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps({"days": self.days, "prev": self.prev}, ensure_ascii=False), encoding="utf-8")
        tmp.replace(STATS_PATH)
        self.dirty = False

    def summary(self, days: int, now: float | None = None) -> dict:
        now = time.time() if now is None else now
        out = []
        for i in range(days - 1, -1, -1):
            d = time.strftime("%Y-%m-%d", time.localtime(now - i * 86400))
            projs = {p: {**{k: (len(v["sessions"]) if k == "sessions" else v[k]) for k in ("active", "tools", "add", "del", "out", "sessions")},
                         **({"work": v["work"]} if v.get("work") else {})}
                     for p, v in self.days.get(d, {}).items()}
            out.append({"date": d, "projects": projs})
        return {"today": out[-1]["date"], "days": out}


stats = Stats()


# ---------- 분류(층 묶음·작업 종류) ----------
ATLAS_MIN_SEC = 300   # 지금 떠 있지 않은 프로젝트는 이만큼 일한 적이 있어야 분류한다(임시 폴더 거르기)


class _AtlasOps:
    """분류 모듈(atlas.py)이 허브에 묻는 것."""
    loop: asyncio.AbstractEventLoop | None = None   # AI 정리는 다른 스레드에서 돈다 — 화면에 알릴 때 이 루프로 넘긴다

    @staticmethod
    def agents() -> list[dict]:
        now = time.time()
        return [{**a, "host": name} for name, h in hub.hosts.items() if hub.state(h, now) != "off" for a in h["agents"] if isinstance(a, dict)]

    @staticmethod
    def projects() -> list[dict]:
        """분류할 프로젝트: 지금 보이는 세션, 일정 파일, 최근 30일에 합쳐서 5분 넘게 일한 것. hints 는 AI 가 성격을 짐작할 세션 제목·목표."""
        hints: dict[str, list] = {}
        for a in _AtlasOps.agents():
            if a.get("project"):
                hints.setdefault(str(a["project"])[:80], []).append(str(a.get("title") or a.get("name") or ""))
        for r in hub.plan():
            hints.setdefault(r["project"], []).append(r.get("goal") or "")
        cut = time.strftime("%Y-%m-%d", time.localtime(time.time() - 30 * 86400))
        for p, sec in _AtlasOps._active(cut).items():
            if sec >= ATLAS_MIN_SEC:
                hints.setdefault(p, [])
        return [{"project": p, "hints": [h for h in v if h]} for p, v in sorted(hints.items()) if p and p != "?"]

    @staticmethod
    def _active(since: str = "") -> dict[str, float]:
        out: dict[str, float] = {}
        for d, projs in list(stats.days.items()):
            if d >= since:
                for p, r in list(projs.items()):
                    out[p] = out.get(p, 0) + (r.get("active") or 0)
        return out

    @staticmethod
    def brief() -> set[str]:
        """남은 기록을 다 합쳐도 잠깐만 일한 프로젝트. 자동 실행이 하루 하나씩 만드는 임시 폴더(claude-1c 등) 같은 것."""
        return {p for p, sec in _AtlasOps._active().items() if sec < ATLAS_MIN_SEC}

    @staticmethod
    def english() -> bool:
        return hub.config.get("language") == "en"

    @classmethod
    def changed(cls) -> None:
        if cls.loop and cls.loop.is_running():
            asyncio.run_coroutine_threadsafe(hub.bump(), cls.loop)


atlas = atlas_mod.Atlas(DATA / "atlas.json", _AtlasOps)


def require_write(request: Request) -> None:
    """OFFICE_TOKEN 이 있으면 쓰기 요청에 같은 토큰을 요구한다(Authorization: Bearer 또는 X-Office-Token).
    '승인·메시지까지'로 등록한 휴대폰(기기 쿠키)도 쓸 수 있다."""
    if not TOKEN:
        return
    got = request.headers.get("x-office-token") or request.headers.get("authorization", "").removeprefix("Bearer ").strip()
    if hmac.compare_digest(got.encode(), TOKEN.encode()):
        return
    d = devices.find(request.cookies.get(DEV_COOKIE, ""))
    if d and d["scope"] == "full":
        return
    raise HTTPException(401, "토큰이 필요하다(OFFICE_TOKEN)")


# ---------- 휴대폰 등록(같은 와이파이) ----------
# 관리 화면이 일회용 코드(10분)를 만들어 이 컴퓨터의 와이파이 주소와 함께 QR 로 보이고, 휴대폰이 그 주소의 /pair 에서 코드를 내면
# 기기 쿠키(1년)를 받는다. 허브에는 쿠키 값의 해시만 둔다(data/devices.json). scope: view(보기) · full(승인·메시지까지)
DEVICES_PATH = DATA / "devices.json"
DEV_COOKIE = "office_dev"
DEV_PAIR_SEC = 600
DEV_PAIR_TRIES = 5


class Devices:
    def __init__(self) -> None:
        try:
            raw = json.loads(DEVICES_PATH.read_text(encoding="utf-8"))
            self.items: list[dict] = raw if isinstance(raw, list) else []
        except (OSError, ValueError):
            self.items = []
        self.pair: dict | None = None   # {code, scope, until, tries}
        self.saved_at = 0.0

    @staticmethod
    def _hash(token: str) -> str:
        return hashlib.sha256(f"claude-office-dev:{token}".encode()).hexdigest()

    def save(self) -> None:
        try:
            DATA.mkdir(parents=True, exist_ok=True)
            tmp = DEVICES_PATH.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.items, ensure_ascii=False, indent=1), encoding="utf-8")
            os.replace(tmp, DEVICES_PATH)
            try:
                os.chmod(DEVICES_PATH, 0o600)
            except OSError:
                pass
            self.saved_at = time.time()
        except OSError as e:
            print(time.strftime("%Y-%m-%d %H:%M:%S"), "기기 목록을 저장하지 못함:", repr(e), flush=True)

    def new_code(self, scope: str) -> dict:
        self.pair = {"code": f"{secrets.randbelow(10 ** 6):06d}", "scope": scope, "until": time.time() + DEV_PAIR_SEC, "tries": 0}
        return self.pair

    def claim(self, code: str, name: str) -> tuple[dict, str] | None:
        p = self.pair
        if not p or p["until"] < time.time():
            return None
        if not secrets.compare_digest(code, p["code"]):
            p["tries"] += 1
            if p["tries"] >= DEV_PAIR_TRIES:   # 여러 번 틀리면 그 코드는 버린다(새로 만들어야 한다)
                self.pair = None
            return None
        self.pair = None
        token = secrets.token_urlsafe(32)
        d = {"id": secrets.token_hex(5), "name": name[:40] or "휴대폰", "scope": p["scope"], "hash": self._hash(token),
             "created": time.time(), "seen": time.time()}
        self.items.append(d)
        self.save()
        return d, token

    def find(self, token: str) -> dict | None:
        if not token:
            return None
        h = self._hash(token)
        d = next((x for x in self.items if hmac.compare_digest(x["hash"], h)), None)
        if d and time.time() - d.get("seen", 0) > 300:   # 마지막으로 본 때는 5분 단위로만 적는다
            d["seen"] = time.time()
            if time.time() - self.saved_at > 300:
                self.save()
        return d

    def public(self) -> list[dict]:
        return [{k: d[k] for k in ("id", "name", "scope", "created", "seen")} for d in self.items]


devices = Devices()


def lan_urls() -> dict:
    """휴대폰이 열 주소 후보: 이 컴퓨터의 와이파이·유선 주소(터널·도커·루프백 빼고). 허브가 127.0.0.1 에만 열려 있으면 알려 준다."""
    port = int(os.environ.get("OFFICE_PORT") or 3006)
    bind = os.environ.get("OFFICE_BIND") or "127.0.0.1"
    ips: list[str] = []
    try:
        import subprocess
        out = subprocess.run(["ifconfig"], capture_output=True, text=True, timeout=3).stdout if sys.platform != "win32" else ""
        name = ""
        for line in out.splitlines():
            if line and not line[0].isspace():
                name = line.split(":")[0]
            m = re.match(r"\s+inet (\d+\.\d+\.\d+\.\d+)", line)
            if m and re.match(r"^(en|eth|wl|wlan)\d", name) and not m.group(1).startswith(("127.", "169.254.")):   # 링크 로컬(케이블 직결)은 휴대폰이 못 닿는다
                ips.append(m.group(1))
    except (OSError, ValueError):
        pass
    try:   # 기본 경로의 주소(Windows·ifconfig 가 없을 때). 패킷은 보내지 않는다
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
        if not ip.startswith(("127.", "169.254.")) and ip not in ips:
            ips.append(ip)
    except OSError:
        pass
    if bind not in ("0.0.0.0", "::", ""):
        ips = [ip for ip in ips if ip == bind]
    return {"urls": [f"http://{ip}:{port}" for ip in ips], "bind": bind, "port": port, "lanOpen": bind in ("0.0.0.0", "::", "") or bool(ips)}



def _view_sig() -> str:
    """보기 쿠키 값: 읽기 토큰으로 만든 서명(토큰 원문은 쿠키에 두지 않는다). 토큰을 바꾸면 예전 쿠키는 무효."""
    return hmac.new(READ_TOKEN.encode(), b"claude-office-view", hashlib.sha256).hexdigest()


def _token_ok(got: str) -> bool:
    return bool(got) and any(t and hmac.compare_digest(got.encode(), t.encode()) for t in (READ_TOKEN, TOKEN))


def can_read(request: Request) -> bool:
    if not READ_TOKEN:
        return True
    c = request.cookies.get(VIEW_COOKIE, "")
    if c and hmac.compare_digest(c.encode(), _view_sig().encode()):
        return True
    if devices.find(request.cookies.get(DEV_COOKIE, "")):   # 등록한 휴대폰
        return True
    got = request.headers.get("x-office-token") or request.headers.get("authorization", "").removeprefix("Bearer ").strip()
    return _token_ok(got)


def require_read(request: Request) -> None:
    if not can_read(request):
        raise HTTPException(401, "보기에 토큰이 필요하다(OFFICE_READ_TOKEN)")


async def _expire_loop() -> None:
    # 수집기가 끊기면 그 세션들이 화면에서 빠지도록 주기적으로 알린다. 요약 기록도 1분마다 파일에 쓴다
    online: dict[str, bool] = {}
    flushed = time.time()
    while True:
        await asyncio.sleep(5)
        try:
            tg.tick()   # 모아 둔 텔레그램 알림: 수집기가 조용해도 주기가 차면 보낸다
            online, flushed = await _expire_tick(online, flushed)
        except Exception as e:   # 한 번의 오류로 끊김 처리·요약 저장이 조용히 멈추지 않게
            print(f"[hub] 주기 작업 오류: {e!r}", file=sys.stderr, flush=True)


async def _expire_tick(online: dict, flushed: float) -> tuple:
    if True:
        now = time.time()
        if now - flushed >= 60:
            flushed = now
            try:
                stats.flush(now)
            except OSError:
                pass
        try:   # 하루 다시보기 기록(15초마다 바뀐 것만). 디스크 오류가 나도 나머지 점검은 계속한다
            timeline.tick({h for h, v in hub.hosts.items() if hub.state(v, now) != "off"}, now)
        except OSError as e:
            print(time.strftime("%Y-%m-%d %H:%M:%S"), "다시보기 기록 실패:", repr(e), flush=True)
        # 하루 넘게 소식이 없는 컴퓨터는 잊는다(이름이 바뀌었거나 치운 컴퓨터가 로비·점검표에 계속 남지 않게)
        gone = [h for h, v in hub.hosts.items() if not hub.online(v, now) and now - v["receivedAt"] > HOST_FORGET_SEC]
        for h in gone:
            del hub.hosts[h]
        cur = {h: hub.state(v, now) for h, v in hub.hosts.items()}
        expired = False
        for m in hub.outbox:   # 수집기가 1분 안에 가져가지 않으면(꺼짐·메시지 받기 꺼짐) 만료
            if m["status"] in ("queued", "sending") and now - m["createdAt"] > OUTBOX_TTL_SEC:
                m.update(status="expired", error="그 컴퓨터의 수집기가 가져가지 않았다(꺼져 있거나 메시지 받기가 꺼짐)")
                expired = True
        if _settle_approvals(now):   # 거둔 요청이 있으면 기다리는 승인 훅을 깨워 끝나게 한다
            expired = True
            async with hub.decided:
                hub.decided.notify_all()
        if cur != online or expired:
            online = cur
            await hub.bump()
        return online, flushed


def _hook_exit_signals(loop: asyncio.AbstractEventLoop) -> list:
    """uvicorn 이 SIGTERM·SIGINT 로 종료를 시작할 때 hub.close() 도 부르게 처리기를 이어 단다.

    uvicorn 은 열린 연결이 다 끝난 뒤에야 lifespan 종료를 부르므로, 그때 깨우면 늦다(대시보드 SSE 가 열려 있으면
    끝나지 않는다). 그래서 신호 처리기 단계에서 깨운다. 앞선 처리기(uvicorn 의 handle_exit)는 그대로 부른다.
    main 스레드가 아니거나(테스트) 앞선 처리기가 없으면 건드리지 않는다. 걸어 둔 신호 목록을 돌려준다."""
    hooked = []
    for name in ("SIGTERM", "SIGINT", "SIGBREAK"):   # SIGBREAK 는 Windows
        sig = getattr(signal, name, None)
        prev = signal.getsignal(sig) if sig is not None else None
        if not callable(prev):
            continue

        def handler(signum, frame, prev=prev):
            loop.call_soon_threadsafe(lambda: asyncio.ensure_future(hub.close()))
            prev(signum, frame)
        try:
            signal.signal(sig, handler)
        except ValueError:   # main 스레드가 아니면 신호 처리기를 바꿀 수 없다
            continue
        hooked.append(name)
    return hooked


@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(_expire_loop())
    _hook_exit_signals(asyncio.get_running_loop())   # uvicorn 은 serve 를 마치면 자기 처리기 이전 것으로 되돌린다
    tg.start(asyncio.get_running_loop())
    _AtlasOps.loop = asyncio.get_running_loop()
    yield
    tg.stop()
    await hub.close()
    try:
        stats.flush()
    except OSError:
        pass
    task.cancel()


app = FastAPI(title="claude-office", docs_url=None, redoc_url=None, lifespan=lifespan)
# 화면 코드는 쓸 때마다 서버에 새 판이 있는지 묻게 한다(no-cache = 바뀌지 않았으면 304 로 바로 끝남).
# 캐시 지시가 없으면 브라우저가 잠깐 동안 묻지도 않고 예전 코드를 써서, 업데이트 뒤에도 화면이 그대로였다
NO_CACHE = {"Cache-Control": "no-cache"}


class _Static(StaticFiles):
    def is_not_modified(self, response_headers, request_headers):
        # 브라우저가 ETag 를 보냈으면 그것만 본다. 기본 동작은 ETag 가 달라도 "그 뒤로 안 바뀜"(날짜)이면 304 를
        # 줘서, 파일 날짜가 더 이른 판으로 바뀌면(다른 폴더의 허브로 옮김·예전 커밋으로 되돌림) 브라우저가
        # 새 index.html 에 예전 office3d.js 를 섞어 써 화면이 깨졌다
        tags = request_headers.get("if-none-match")
        if tags is not None:
            return response_headers.get("etag") in [x.strip(" W/") for x in tags.split(",")]
        return super().is_not_modified(response_headers, request_headers)

    async def get_response(self, path, scope):
        r = await super().get_response(path, scope)
        r.headers.setdefault("Cache-Control", "no-cache")
        return r


app.mount("/static", _Static(directory=STATIC), name="static")


@app.get("/")
async def index(request: Request) -> FileResponse:
    return FileResponse(STATIC / ("index.html" if can_read(request) else "login.html"), headers=NO_CACHE)


@app.get("/admin")
async def admin(request: Request) -> FileResponse:
    return FileResponse(STATIC / ("admin.html" if can_read(request) else "login.html"), headers=NO_CACHE)


class Login(BaseModel):
    token: str = Field(min_length=1, max_length=200)


@app.post("/api/login")
async def login(b: Login) -> JSONResponse:
    """보기 잠금(OFFICE_READ_TOKEN)일 때 토큰을 확인하고 보기 쿠키(1년)를 준다. 틀리면 1초 쉬고 401."""
    if not READ_TOKEN:
        return JSONResponse({"ok": True})
    if not _token_ok(b.token.strip()):
        await asyncio.sleep(1)
        raise HTTPException(401, "토큰이 맞지 않다")
    r = JSONResponse({"ok": True})
    r.set_cookie(VIEW_COOKIE, _view_sig(), max_age=365 * 86400, httponly=True, samesite="lax")
    return r


@app.get("/pair")
async def pair_page() -> FileResponse:
    return FileResponse(STATIC / "pair.html", headers=NO_CACHE)


class DevPair(BaseModel):
    scope: Literal["view", "full"] = "view"


@app.post("/api/devices/pair", dependencies=[Depends(require_write)])
async def devices_pair(b: DevPair) -> dict:
    p = devices.new_code(b.scope)
    return {"code": p["code"], "until": p["until"], "scope": p["scope"], **lan_urls()}


class DevClaim(BaseModel):
    code: str = Field(min_length=6, max_length=6)
    name: str = Field("", max_length=40)


@app.post("/api/devices/claim")
async def devices_claim(b: DevClaim) -> JSONResponse:
    r = devices.claim(b.code.strip(), b.name.strip())
    if not r:
        await asyncio.sleep(1)
        raise HTTPException(401, "코드가 맞지 않거나 지났다 — 관리 화면에서 새 QR 을 만든다")
    d, token = r
    resp = JSONResponse({"ok": True, "device": {k: d[k] for k in ("id", "name", "scope")}})
    resp.set_cookie(DEV_COOKIE, token, max_age=365 * 86400, httponly=True, samesite="lax")
    return resp


@app.get("/api/devices/me")
async def devices_me(request: Request) -> dict:
    d = devices.find(request.cookies.get(DEV_COOKIE, ""))
    return {"device": {k: d[k] for k in ("id", "name", "scope")} if d else None}


@app.get("/api/devices", dependencies=[Depends(require_write)])
async def devices_list() -> dict:
    return {"devices": devices.public(), **lan_urls()}


@app.delete("/api/devices/{did}", dependencies=[Depends(require_write)])
async def devices_delete(did: str) -> dict:
    before = len(devices.items)
    devices.items = [d for d in devices.items if d["id"] != did]
    if len(devices.items) == before:
        raise HTTPException(404, "그 기기가 없다")
    devices.save()
    return {"ok": True}


@app.post("/api/logout")
async def logout() -> JSONResponse:
    r = JSONResponse({"ok": True})
    r.delete_cookie(VIEW_COOKIE)
    return r


@app.get("/admin/")
async def admin_slash() -> RedirectResponse:
    return RedirectResponse("/admin")


@app.get("/favicon.ico", include_in_schema=False)
async def favicon() -> FileResponse:
    # 링크 태그를 안 읽는 도구(북마크·RSS 리더 등)가 찾는 자리. PNG 를 그대로 준다(브라우저는 형식을 가리지 않는다)
    return FileResponse(STATIC / "favicon-32.png", media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})


@app.get("/health")
async def health() -> dict:
    return {"ok": True, "hosts": len(hub.hosts), "version": hub.version, "auth": bool(TOKEN), "readLock": bool(READ_TOKEN)}


def _check_machine(host: str, body: dict) -> str:
    """같은 호스트 이름을 다른 컴퓨터(machine id)가 쓰면 409. 예전 수집기(id 없음)는 넘긴다."""
    m = body.get("machine")
    m = m if isinstance(m, str) and re.fullmatch(r"[0-9a-f]{12,32}", m) else ""
    h = hub.hosts.get(host)
    if m and h and h.get("machine") and h["machine"] != m and hub.online(h, time.time()):
        hub.conflicts[host] = time.time()
        raise HTTPException(409, f"같은 이름({host})의 다른 컴퓨터가 이미 보내고 있다. 한쪽 .env 의 CLAUDE_OFFICE_HOST 를 바꾼다")
    return m


def _host_of(body: dict) -> str:
    host = str(body.get("host", ""))[:40]
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,40}", host):
        raise HTTPException(400, "host 형식이 맞지 않다")
    return host


SETUP_INTS = ("roots", "hooks", "approveHook", "statusline", "todoTools", "gitDenied", "rules", "progressSkill")
SETUP_BOOLS = ("messagesEnv", "approveEnv")


def _meta_of(body: dict) -> dict:
    """수집기가 알려 준 그 컴퓨터의 설정 상태. 아는 키만 형식을 맞춰 남긴다."""
    meta = body.get("meta") if isinstance(body.get("meta"), dict) else {}
    out = {"checklistRule": bool(meta.get("checklistRule"))} if "checklistRule" in meta else {}
    su = meta.get("setup")
    if isinstance(su, dict):
        clean = {k: max(0, min(int(su[k]), 99)) for k in SETUP_INTS
                 if isinstance(su.get(k), int) and not isinstance(su.get(k), bool)}
        clean.update({k: bool(su[k]) for k in SETUP_BOOLS if k in su})
        if su.get("os") in ("mac", "windows", "linux"):
            clean["os"] = su["os"]
        for k in ("repo", "python", "pythonApp"):
            if isinstance(su.get(k), str) and su[k]:
                clean[k] = su[k][:200]
        rows = su.get("rootsDetail")
        if isinstance(rows, list):
            clean["rootsDetail"] = [
                {"label": str(r.get("label", ""))[:160], **{k: bool(r.get(k)) for k in ("hooks", "approveHook", "statusline", "todoTools", "rule")},
                 **({"progressSkill": bool(r["progressSkill"])} if "progressSkill" in r else {})}
                for r in rows[:20] if isinstance(r, dict)]
        out["setup"] = clean
    sy = meta.get("sys")
    if isinstance(sy, dict):   # 그 컴퓨터의 CPU·GPU·메모리·디스크 사용률(0~100, 잴 수 없으면 None)과 메모리·디스크 크기
        num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)   # noqa: E731
        out["sys"] = {k: (max(0, min(100, int(sy[k]))) if num(sy.get(k)) else None) for k in ("cpu", "gpu", "mem", "disk")}
        out["sys"].update({k: int(sy[k]) for k in ("memTotal", "diskTotal", "ts") if num(sy.get(k)) and sy[k] >= 0})
    return out


# ---------- 일정·진척 ----------
# 수집기가 그 컴퓨터의 일정 파일(~/.claude-office/progress/*.json, Claude 의 progress 스킬이 쓴다)을 meta.progress 로 보낸다.
# 컴퓨터가 꺼져도 마지막 값을 보여 주려고 파일에 남긴다. 같은 프로젝트를 여러 컴퓨터가 보내면 가장 최근에 고친 것을 쓴다.
PROGRESS_PATH = DATA / "progress.json"
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_MS_STATES = ("completed", "in_progress", "pending")


def _progress_of(meta: dict) -> list | None:
    """meta.progress 를 형식에 맞춰 남긴다. 키가 없으면(예전 수집기) None — 저장해 둔 값을 건드리지 않는다."""
    rows = meta.get("progress")
    if not isinstance(rows, list):
        return None
    text = lambda v, n: v[:n] if isinstance(v, str) else ""                      # noqa: E731
    date = lambda v: v if isinstance(v, str) and _DATE_RE.match(v) else ""       # noqa: E731
    out = []
    for r in rows[:50]:
        if not isinstance(r, dict) or not isinstance(r.get("project"), str) or not r["project"].strip():
            continue
        ms = [{"t": text(m.get("t"), 80), "due": date(m.get("due")), "st": m.get("st") if m.get("st") in _MS_STATES else "pending"}
              for m in (r.get("ms") if isinstance(r.get("ms"), list) else [])[:20] if isinstance(m, dict) and text(m.get("t"), 80)]
        if not ms:
            continue
        ts = r.get("ts")
        out.append({"project": r["project"].strip()[:80], "goal": text(r.get("goal"), 80), "due": date(r.get("due")),
                    "next": text(r.get("next"), 120), "risk": text(r.get("risk"), 120),
                    "ts": int(ts) if isinstance(ts, (int, float)) and not isinstance(ts, bool) and ts > 0 else 0, "ms": ms})
    return out


def _load_progress() -> dict:
    try:
        raw = json.loads(PROGRESS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {h: rows for h, rows in raw.items() if isinstance(h, str) and isinstance(rows, list)} if isinstance(raw, dict) else {}


def _set_progress(host: str, rows: list | None) -> bool:
    """그 컴퓨터의 일정을 바꿔 넣는다(None 이면 그대로). 바뀌었으면 파일에 남기고 True."""
    if rows is None or hub.progress.get(host, []) == rows:
        return False
    if rows:
        hub.progress[host] = rows
    else:
        hub.progress.pop(host, None)
    try:
        DATA.mkdir(parents=True, exist_ok=True)
        tmp = PROGRESS_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(hub.progress, ensure_ascii=False), encoding="utf-8")
        tmp.replace(PROGRESS_PATH)
    except OSError as e:
        print(time.strftime("%Y-%m-%d %H:%M:%S"), "일정 저장 실패:", repr(e), flush=True)
    return True


hub.progress = _load_progress()


def _seq_of(v) -> int | None:
    return v if isinstance(v, int) and not isinstance(v, bool) else None


@app.post("/api/ingest", dependencies=[Depends(require_write)])
async def ingest(request: Request) -> dict:
    """수집기가 그 컴퓨터의 세션 전체를 보낸다(처음·다시 맞출 때). seq 를 주면 이어서 바뀐 것만 받을 수 있다."""
    body = await request.json()
    host = _host_of(body)
    agents = body.get("agents")
    if not isinstance(agents, list) or len(agents) > 200:
        raise HTTPException(400, "host·agents 형식이 맞지 않다")
    meta = _meta_of(body)
    machine = _check_machine(host, body)
    plan = _set_progress(host, _progress_of(body.get("meta") if isinstance(body.get("meta"), dict) else {}))
    prev = hub.hosts.get(host)
    hub.hosts[host] = {"receivedAt": time.time(), "agents": agents, "meta": meta, "seq": _seq_of(body.get("seq")), "machine": machine}
    stats.observe(host, agents, work=lambda a: atlas.work_of(host, a)[0])
    tg.observe(host, agents)
    timeline.observe(host, agents)
    if plan or prev is None or prev["agents"] != agents or prev.get("meta") != meta or prev.get("offline"):
        await hub.bump()
    return _ingest_reply(host)


def _ingest_reply(host: str) -> dict:
    """수집기에게: 받았다 + 답을 텔레그램으로 보낼 세션(붙인 시각). 붙인 세션이 없으면 relay 를 싣지 않는다."""
    relay = tg.relay_for(host)
    return {"ok": True, **({"relay": relay} if relay else {})}


@app.post("/api/ingest/patch", dependencies=[Depends(require_write)])
async def ingest_patch(request: Request) -> dict:
    """바뀐 세션만 받는다: set(바뀌거나 새로 생긴 세션 전체) · del(사라진 id) · order(id 순서).
    허브가 아는 마지막 seq 가 base 와 다르면(허브 재시작·놓친 전송) resync 를 돌려줘 수집기가 전체를 다시 보낸다."""
    body = await request.json()
    host = _host_of(body)
    machine = _check_machine(host, body)
    h = hub.hosts.get(host)
    base, seq = _seq_of(body.get("base")), _seq_of(body.get("seq"))
    if not h or h.get("offline") or h.get("seq") is None or base != h["seq"] or seq is None:
        return {"ok": False, "resync": True}
    set_, dels, order = body.get("set") or [], body.get("del") or [], body.get("order")
    if not (isinstance(set_, list) and isinstance(dels, list) and isinstance(order, list)) \
            or len(set_) > 200 or len(dels) > 400 or len(order) > 200 \
            or not all(isinstance(a, dict) and isinstance(a.get("id"), str) for a in set_):
        raise HTTPException(400, "set·del·order 형식이 맞지 않다")
    by = {a.get("id"): a for a in h["agents"]}
    for i in dels:
        by.pop(i, None)
    for a in set_:
        by[a["id"]] = a
    agents = [by[i] for i in order if isinstance(i, str) and i in by]
    meta = _meta_of(body)
    plan = _set_progress(host, _progress_of(body.get("meta") if isinstance(body.get("meta"), dict) else {}))
    changed = plan or bool(set_ or dels) or [a.get("id") for a in h["agents"]] != [a.get("id") for a in agents] or h.get("meta") != meta
    hub.hosts[host] = {"receivedAt": time.time(), "agents": agents, "meta": meta, "seq": seq, "machine": machine}
    stats.observe(host, agents, work=lambda a: atlas.work_of(host, a)[0])
    tg.observe(host, agents)
    timeline.observe(host, agents)
    if changed:
        await hub.bump()
    return _ingest_reply(host)


class Bye(BaseModel):
    host: str = Field(min_length=1, max_length=40)


@app.post("/api/hosts/bye", dependencies=[Depends(require_write)])
async def host_bye(b: Bye) -> dict:
    """수집기가 정상 종료(SIGTERM·Ctrl+C)하며 알린다. 30초를 기다리지 않고 바로 끊김으로 본다."""
    h = hub.hosts.get(b.host)
    if h and not h.get("offline"):
        h["offline"] = True
        await hub.bump()
    return {"ok": True}


@app.get("/api/state", dependencies=[Depends(require_read)])
async def state() -> dict:
    return hub.snapshot()


PATCH_KEYS = ("config", "messaging", "messages", "approvals", "approvalsReady", "telegram", "progress", "atlas")


def _agent_key(a: dict) -> str:
    return f"{a.get('host')}/{a.get('id')}"


def _sent_view(snap: dict) -> dict:
    """연결마다 마지막으로 보낸 상태를 비교하기 쉬운 문자열로 기억한다."""
    return {"agents": {_agent_key(a): json.dumps(a, sort_keys=True, ensure_ascii=False) for a in snap["agents"]},
            "order": [_agent_key(a) for a in snap["agents"]],
            **{k: json.dumps(snap[k], sort_keys=True, ensure_ascii=False) for k in PATCH_KEYS}}


def _patch(prev: dict, snap: dict) -> dict:
    """화면에 보낼 차분: 바뀐 세션 전체(set), 사라진 키(del), 순서가 바뀌었으면 order, 바뀐 설정·메시지."""
    out = {"version": snap["version"], "now": snap["now"], "hosts": snap["hosts"], "set": [], "del": []}
    keys = []
    for a in snap["agents"]:
        k = _agent_key(a)
        keys.append(k)
        if prev["agents"].get(k) != json.dumps(a, sort_keys=True, ensure_ascii=False):
            out["set"].append(a)
    now_keys = set(keys)
    out["del"] = [k for k in prev["agents"] if k not in now_keys]
    if keys != prev["order"]:
        out["order"] = keys
    for k in PATCH_KEYS:
        if json.dumps(snap[k], sort_keys=True, ensure_ascii=False) != prev[k]:
            out[k] = snap[k]
    return out


@app.get("/api/stream", dependencies=[Depends(require_read)])
async def stream(request: Request) -> StreamingResponse:
    async def gen():
        seen, sent = -1, None
        while not hub.closing and not await request.is_disconnected():
            if hub.version != seen:
                seen = hub.version
                snap = hub.snapshot()
                if sent is None:   # 이 연결의 첫 소식은 전체, 그다음부터는 바뀐 것만(event: patch)
                    yield f"data: {json.dumps(snap, ensure_ascii=False)}\n\n"
                else:
                    yield f"event: patch\ndata: {json.dumps(_patch(sent, snap), ensure_ascii=False)}\n\n"
                sent = _sent_view(snap)
                continue
            try:
                async with hub.changed:
                    await asyncio.wait_for(hub.changed.wait(), timeout=15)
            except asyncio.TimeoutError:
                yield ": keep-alive\n\n"
    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---------- 대시보드 → 세션 메시지 ----------
# 흐름: 화면이 /api/sessions/message 로 맡김 → 그 컴퓨터의 수집기가 /api/outbox/wait(롱폴링)로 바로 받아
#       세션 수신함 소켓에 쓰고 → /api/outbox/result 로 결과를 알린다. 허브는 세션에 직접 닿지 않는다.
# 켜는 조건: 허브 OFFICE_TOKEN + 관리 화면 '메시지 보내기' + 그 컴퓨터 수집기 CLAUDE_OFFICE_MESSAGES=on


class OutMessage(BaseModel):
    host: str = Field(min_length=1, max_length=40)
    session: str = Field(min_length=1, max_length=80)
    text: str = Field(min_length=1, max_length=MAX_MESSAGE)


def _require_messaging() -> None:
    if not TOKEN:
        raise HTTPException(403, "메시지 보내기는 허브에 OFFICE_TOKEN 을 정해야 쓸 수 있다")
    if not hub.config.get("messaging"):
        raise HTTPException(403, "관리 화면에서 '대시보드에서 메시지 보내기'가 꺼져 있다")


@app.post("/api/sessions/message", dependencies=[Depends(require_write)])
async def send_message(m: OutMessage) -> dict:
    _require_messaging()
    mid = await queue_message(m.host, m.session, m.text)
    return {"id": mid, "status": "queued"}


async def queue_message(host: str, session: str, text: str, via: str = "") -> str:
    """세션에 보낼 메시지를 큐에 넣는다(화면·텔레그램). 보낼 수 없으면 HTTPException(404·409). via: 어디서 왔나(수집기가 머리말에 쓴다)."""
    h = hub.hosts.get(host)
    agent = next((a for a in (h or {}).get("agents", []) if a.get("id") == session), None)
    if not agent or h.get("offline"):
        raise HTTPException(404, "그 세션이 지금 보이지 않는다")
    if not agent.get("canMessage"):
        raise HTTPException(409, "그 컴퓨터의 수집기가 메시지를 받지 않는다(CLAUDE_OFFICE_MESSAGES 꺼짐·Windows·수신함 없음)")
    now = time.time()
    item = {"id": hashlib.sha256(f"{now}{session}{text}".encode()).hexdigest()[:12], "host": host,
            "session": session, "text": text[:MAX_MESSAGE], "preview": text[:60], "status": "queued", "error": "",
            "createdAt": now, **({"via": via} if via else {})}
    hub.outbox = (hub.outbox + [item])[-50:]
    async with hub.queued:
        hub.queued.notify_all()
    await hub.bump()
    return item["id"]


class Pull(BaseModel):
    host: str = Field(min_length=1, max_length=40)


def _has_queued(host: str) -> bool:
    return any(m["host"] == host and m["status"] == "queued" for m in hub.outbox)


async def _claim(host: str) -> dict:
    out = []
    for m in hub.outbox:
        if m["host"] == host and m["status"] == "queued":
            m["status"] = "sending"
            out.append({"id": m["id"], "session": m["session"], "text": m["text"], **({"via": m["via"]} if m.get("via") else {})})
    if out:
        await hub.bump()
    return {"messages": out}


@app.post("/api/outbox/pull", dependencies=[Depends(require_write)])
async def outbox_pull(p: Pull) -> dict:
    """예전 수집기용(1초마다 가져가기). 새 수집기는 /api/outbox/wait 를 쓴다."""
    _require_messaging()
    return await _claim(p.host)


class Wait(BaseModel):
    host: str = Field(min_length=1, max_length=40)
    timeout: float = Field(WAIT_MAX_SEC, strict=True)   # 숫자만 — 문자열("nan"·"5")·참거짓은 422

    @field_validator("timeout", mode="before")
    @classmethod
    def _finite(cls, v):
        # NaN 이면 deadline 비교가 늘 거짓이라 끝없이 돈다. 422 로 돌려주면 응답에 NaN 이 실려 직렬화가 깨지므로
        # 유한한 값으로 바꾼다: NaN·-무한 → 0(바로 빈 응답), +무한 → 상한
        if isinstance(v, float) and not math.isfinite(v):
            return WAIT_MAX_SEC if v > 0 else 0.0
        return v


@app.post("/api/outbox/wait", dependencies=[Depends(require_write)])
async def outbox_wait(p: Wait, request: Request) -> dict:
    """롱폴링: 그 컴퓨터 앞으로 쌓인 메시지가 있으면 바로, 없으면 생길 때까지(최대 25초) 기다렸다 돌려준다."""
    _require_messaging()
    wait = p.timeout if math.isfinite(p.timeout) else 0.0
    deadline = time.monotonic() + min(max(wait, 0.0), WAIT_MAX_SEC)
    while True:
        async with hub.queued:
            left = deadline - time.monotonic()
            if not _has_queued(p.host) and left > 0 and not hub.closing:
                try:   # 5초마다 깨어 수집기가 끊었는지 본다
                    await asyncio.wait_for(hub.queued.wait(), timeout=min(left, 5))
                except asyncio.TimeoutError:
                    pass
        # 기다리는 사이 수집기가 끊었으면 메시지를 가져가지 않는다(다음 연결이 받게)
        if await request.is_disconnected():
            return {"messages": []}
        if _has_queued(p.host):
            return await _claim(p.host)
        if deadline - time.monotonic() <= 0 or hub.closing:   # 허브가 끝나는 중이면 빈 응답으로 바로 돌려보낸다
            return {"messages": []}


class Result(BaseModel):
    host: str
    id: str
    ok: bool
    error: str = ""


@app.post("/api/outbox/result", dependencies=[Depends(require_write)])
async def outbox_result(r: Result) -> dict:
    for m in hub.outbox:
        if m["id"] == r.id and m["host"] == r.host:
            m.update(status="sent" if r.ok else "failed", error=r.error[:200])
            m["text"] = ""   # 전달이 끝난 본문은 허브 메모리에 남기지 않는다(미리보기만)
            tg.on_result(m["id"], r.ok, r.error[:200])
            await hub.bump()
            break
    return {"ok": True}


# ---------- 대시보드에서 권한 승인 ----------
# 흐름: 그 컴퓨터의 승인 훅(hooks/claude_office_approve.py, PermissionRequest)이 /api/approvals 로 요청을 올리고
#       /api/approvals/wait 로 결정을 기다린다 → 화면에서 허용·거절(/api/approvals/{id}/decide) → 훅이 결정을
#       Claude Code 에 돌려준다. 터미널 권한 창은 그동안에도 떠 있고, 사람이 먼저 답하면 그쪽이 이긴다.
#       그 세션이 더는 '승인 대기'가 아니게 되면(터미널에서 답함·끝남) 요청은 gone 이 되어 훅이 조용히 끝난다.
# 켜는 조건: 허브 OFFICE_TOKEN + 관리 화면 '대시보드에서 승인' + 그 컴퓨터 .env CLAUDE_OFFICE_APPROVE=on + 승인 훅 설치
APPROVAL_TTL_SEC = 590      # 훅 시간 제한(600초)보다 조금 짧게
APPROVAL_GRACE_SEC = 8      # 요청 직후에는 수집기가 아직 '승인 대기'를 못 봤을 수 있다
APPROVAL_GONE_SEC = 4       # 세션이 승인 대기가 아닌 채로 이만큼 지나면 요청을 거둔다


def _require_approvals() -> None:
    if not TOKEN:
        raise HTTPException(403, "대시보드 승인은 허브에 OFFICE_TOKEN 을 정해야 쓸 수 있다")
    if not hub.config.get("approvals"):
        raise HTTPException(403, "관리 화면에서 '대시보드에서 승인'이 꺼져 있다")


def _settle_approvals(now: float) -> bool:
    """끝난 요청을 정리한다: 시간 초과·컴퓨터 끊김·세션이 더는 승인 대기가 아님 → gone. 바뀌었으면 True."""
    changed = False
    for x in list(hub.approvals.values()):
        if x["status"] != "pending":
            if now - (x.get("decidedAt") or x["createdAt"]) > 120:
                del hub.approvals[x["id"]]
            continue
        h = hub.hosts.get(x["host"])
        agent = next((a for a in (h or {}).get("agents", []) if a.get("id") == x["session"]), None)
        waiting = bool(agent) and agent.get("kind") == "approval" and bool(h) and hub.online(h, now)
        if waiting:
            x["notSince"] = None
        elif now - x["createdAt"] > APPROVAL_GRACE_SEC:
            x["notSince"] = x.get("notSince") or now
            if now - x["notSince"] >= APPROVAL_GONE_SEC:
                x.update(status="gone", decidedAt=now)
                changed = True
        if x["status"] == "pending" and now - x["createdAt"] > APPROVAL_TTL_SEC:
            x.update(status="gone", decidedAt=now)
            changed = True
    return changed


class ApprovalIn(BaseModel):
    host: str = Field(pattern=r"^[A-Za-z0-9._-]{1,40}$")
    session: str = Field(min_length=1, max_length=80)
    toolUseId: str = Field("", max_length=120)
    tool: str = Field(min_length=1, max_length=64)
    preview: str = Field("", max_length=600)


@app.post("/api/approvals", dependencies=[Depends(require_write)])
async def approval_request(a: ApprovalIn) -> dict:
    _require_approvals()
    now = time.time()
    for x in hub.approvals.values():   # 같은 도구 호출로 다시 오면(훅 재시도) 그 요청을 그대로
        if a.toolUseId and x["toolUseId"] == a.toolUseId and x["host"] == a.host and x["status"] == "pending":
            return {"id": x["id"]}
    aid = hashlib.sha256(f"{now}{a.host}{a.session}{a.toolUseId}".encode()).hexdigest()[:16]
    hub.approvals[aid] = {"id": aid, "host": a.host, "session": a.session, "toolUseId": a.toolUseId, "tool": a.tool,
                          "preview": a.preview, "createdAt": now, "status": "pending", "notSince": None}
    if len(hub.approvals) > 100:   # 넘치면 오래된 끝난 것부터
        for k in sorted(hub.approvals, key=lambda k: hub.approvals[k]["createdAt"])[:20]:
            if hub.approvals[k]["status"] != "pending":
                del hub.approvals[k]
    await hub.bump()
    return {"id": aid}


class ApprovalWait(BaseModel):
    id: str = Field(min_length=1, max_length=32)
    timeout: float = 25

    @field_validator("timeout")
    @classmethod
    def _finite_wait(cls, v):
        return v if math.isfinite(v) else 0


@app.post("/api/approvals/wait", dependencies=[Depends(require_write)])
async def approval_wait(w: ApprovalWait, request: Request) -> dict:
    """결정이 나거나(allow·deny), 요청이 거둬지거나(gone), timeout 이 지나면(pending) 답한다."""
    deadline = time.monotonic() + max(0.0, min(w.timeout, WAIT_MAX_SEC))
    while True:
        x = hub.approvals.get(w.id)
        if not x:
            return {"status": "gone"}
        if x["status"] != "pending" or hub.closing:
            return {"status": x["status"]}
        left = deadline - time.monotonic()
        if left <= 0 or await request.is_disconnected():
            return {"status": "pending"}
        try:
            async with hub.decided:
                await asyncio.wait_for(hub.decided.wait(), timeout=min(left, 5))
        except asyncio.TimeoutError:
            pass


@app.get("/api/approvals/{aid}", dependencies=[Depends(require_write)])
async def approval_detail(aid: str) -> dict:
    """명령 미리보기까지. 쓰기 토큰이 있어야 본다."""
    x = hub.approvals.get(aid)
    if not x:
        raise HTTPException(404, "그 요청이 없다")
    return {k: x[k] for k in ("id", "host", "session", "tool", "preview", "createdAt", "status")}


class Decision(BaseModel):
    decision: Literal["allow", "deny"]


@app.post("/api/approvals/{aid}/decide", dependencies=[Depends(require_write)])
async def approval_decide(aid: str, d: Decision) -> dict:
    _require_approvals()
    return {"ok": True, "status": await decide_approval(aid, d.decision)}


async def decide_approval(aid: str, decision: str) -> str:
    x = hub.approvals.get(aid)
    if not x:
        raise HTTPException(404, "그 요청이 없다")
    if x["status"] != "pending":
        raise HTTPException(409, f"이미 끝난 요청이다({x['status']})")
    x.update(status=decision, decidedAt=time.time())
    async with hub.decided:
        hub.decided.notify_all()
    await hub.bump()
    return x["status"]


# ---------- 텔레그램 ----------
# 봇 토큰(OFFICE_TELEGRAM_TOKEN)이 있으면 허브가 봇을 돌린다(hub/tgbridge.py). 연결·붙이기·답 전달은 쓰기 토큰이 필요하다
class _TgOps:
    """텔레그램 다리가 허브에 하는 일."""

    @staticmethod
    def agents() -> list[dict]:
        now = time.time()
        return [{**a, "host": name} for name, h in hub.hosts.items() if hub.state(h, now) == "on" for a in h["agents"]]

    @staticmethod
    def config() -> dict:
        return hub.config

    @staticmethod
    async def send(host: str, session: str, text: str) -> tuple[str, str]:
        if not TOKEN or not hub.config.get("messaging"):
            return "", "관리 화면에서 '대시보드에서 메시지 보내기'를 켜야 합니다(허브 OFFICE_TOKEN 도 필요)"
        try:
            return await queue_message(host, session, text, via="telegram"), ""
        except HTTPException as e:
            return "", str(e.detail)

    @staticmethod
    async def decide(aid: str, decision: str) -> str:
        if not TOKEN or not hub.config.get("approvals"):
            return "관리 화면에서 '대시보드에서 승인'이 꺼져 있다"
        try:
            await decide_approval(aid, decision)
            return ""
        except HTTPException as e:
            return str(e.detail)

    @staticmethod
    def pending(host: str, session: str) -> dict | None:
        return next((x for x in hub.approvals.values() if x["host"] == host and x["session"] == session and x["status"] == "pending"), None)

    @staticmethod
    async def bump() -> None:
        await hub.bump()


tg = tgbridge.Bridge(os.environ.get("OFFICE_TELEGRAM_TOKEN", ""), DATA / "telegram.json", _TgOps())


def _require_tg() -> None:
    if not tg.enabled:
        raise HTTPException(404, "허브 .env 에 OFFICE_TELEGRAM_TOKEN 이 없다")


@app.post("/api/telegram/pair", dependencies=[Depends(require_write)])
async def tg_pair() -> dict:
    """연결 코드(6자리, 10분). 텔레그램 봇에게 이 코드를 보낸 개인 채팅이 연결된다."""
    _require_tg()
    out = tg.new_code()
    await hub.bump()
    return out


class TgRelay(BaseModel):
    host: str = Field(min_length=1, max_length=40)
    session: str = Field(min_length=1, max_length=80)
    items: list[dict] = Field(default=[], max_length=20)


@app.post("/api/telegram/relay", dependencies=[Depends(require_write)])
async def tg_relay(r: TgRelay) -> dict:
    """수집기가 붙인 세션의 답(턴의 마지막 말)을 보낸다. 공개 상태에는 싣지 않고 텔레그램으로만."""
    n = tg.relay(r.host, r.session, r.items)
    if n:
        await hub.bump()
    return {"ok": True, "sent": n}


class TgBind(BaseModel):
    link: str = Field(min_length=1, max_length=16)
    host: str = Field("", max_length=40)
    session: str = Field("", max_length=80)   # 비우면 떼기


@app.post("/api/telegram/bind", dependencies=[Depends(require_write)])
async def tg_bind(b: TgBind) -> dict:
    _require_tg()
    link = tg.link_by_id(b.link)
    if not link:
        raise HTTPException(404, "그 텔레그램 연결이 없다")
    if not b.session:
        link["bind"] = None
        tg.save()
        await hub.bump()
        return {"ok": True}
    if not any(a["host"] == b.host and a["id"] == b.session for a in _TgOps.agents()):
        raise HTTPException(404, "그 세션이 지금 보이지 않는다")
    await tg.bind(link, b.host, b.session)
    return {"ok": True}


class TgLink(BaseModel):
    muted: bool | None = None
    hosts: list[Annotated[str, Field(max_length=40)]] | None = Field(None, max_length=50)
    accounts: list[Annotated[str, Field(pattern=r"^[0-9a-f]{6,16}$")]] | None = Field(None, max_length=50)


@app.put("/api/telegram/links/{lid}", dependencies=[Depends(require_write)])
async def tg_link_update(lid: str, b: TgLink) -> dict:
    _require_tg()
    link = tg.link_by_id(lid)
    if not link:
        raise HTTPException(404, "그 텔레그램 연결이 없다")
    if b.muted is not None:
        link["muted"] = b.muted
    f = dict(link.get("filter") or {})
    if b.hosts is not None:
        f["hosts"] = b.hosts
    if b.accounts is not None:
        f["accounts"] = b.accounts
    link["filter"] = {k: v for k, v in f.items() if v}
    tg.save()
    await hub.bump()
    return {"ok": True}


@app.delete("/api/telegram/links/{lid}", dependencies=[Depends(require_write)])
async def tg_link_delete(lid: str) -> dict:
    _require_tg()
    link = tg.link_by_id(lid)
    if not link:
        raise HTTPException(404, "그 텔레그램 연결이 없다")
    tg.data["links"] = [x for x in tg.data["links"] if x is not link]
    tg.save()
    await hub.bump()
    return {"ok": True}


# ---------- 하루 다시보기 ----------
# 15초마다 세션 상태(층·제목·상태·도구·막힘·서브에이전트 수)에서 바뀐 것만 날짜별 파일(data/timeline/YYYY-MM-DD.jsonl)에 적는다.
# 한 줄 = {"t": 시각, "s": {"host/세션": [층, 제목, 상태, 도구, 막힘, 서브에이전트 수]}, "d": [사라진 세션]}.
# 날이 바뀌거나 허브가 다시 뜨면 첫 줄에 그때 보이는 세션을 모두 적어, 어느 파일이든 처음부터 읽으면 그 날을 다시 그릴 수 있다
TIMELINE_DIR = DATA / "timeline"
TIMELINE_SEC = 15
TIMELINE_KEEP_DAYS = 14
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class Timeline:
    def __init__(self) -> None:
        self.cur: dict[str, dict] = {}       # host -> {세션: 줄}
        self.written: dict[str, list] = {}   # 오늘 파일에 마지막으로 적은 상태
        self.day = ""
        self.at = 0.0

    @staticmethod
    def row(a: dict) -> list:
        return [str(a.get("project") or a.get("name") or "?")[:60], str(a.get("title") or a.get("name") or "")[:40],
                str(a.get("kind") or "idle")[:12], str(a.get("tool") or "")[:24], 1 if a.get("stalled") else 0,
                len(a.get("subagents") or [])]

    def observe(self, host: str, agents: list) -> None:
        self.cur[host] = {a["id"]: self.row(a) for a in agents if isinstance(a, dict) and isinstance(a.get("id"), str)}

    def tick(self, live: set, now: float | None = None) -> bool:
        """TIMELINE_SEC 마다 바뀐 것을 적는다. live: 지금 세션을 보이는 컴퓨터. 적었으면 True."""
        now = time.time() if now is None else now
        if now - self.at < TIMELINE_SEC:
            return False
        self.at = now
        day = time.strftime("%Y-%m-%d", time.localtime(now))
        if day != self.day:
            self.day, self.written = day, {}
            self.prune(now)
        cur = {f"{h}/{i}": r for h, rows in self.cur.items() if h in live for i, r in rows.items()}
        changed = {k: r for k, r in cur.items() if self.written.get(k) != r}
        gone = [k for k in self.written if k not in cur]
        if not changed and not gone:
            return False
        line = {"t": round(now), **({"s": changed} if changed else {}), **({"d": gone} if gone else {})}
        TIMELINE_DIR.mkdir(parents=True, exist_ok=True)
        with open(TIMELINE_DIR / f"{day}.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps(line, ensure_ascii=False, separators=(",", ":")) + "\n")
        self.written = cur
        return True

    @staticmethod
    def prune(now: float) -> None:
        cut = time.strftime("%Y-%m-%d", time.localtime(now - TIMELINE_KEEP_DAYS * 86400))
        for p in TIMELINE_DIR.glob("*.jsonl") if TIMELINE_DIR.is_dir() else []:
            if p.stem < cut:
                try:
                    p.unlink()
                except OSError:
                    pass

    @staticmethod
    def days() -> list[str]:
        return sorted((p.stem for p in TIMELINE_DIR.glob("*.jsonl") if _DAY.match(p.stem)), reverse=True) if TIMELINE_DIR.is_dir() else []

    @staticmethod
    def frames(day: str) -> list[dict]:
        out = []
        try:
            with open(TIMELINE_DIR / f"{day}.jsonl", encoding="utf-8") as f:
                for line in f:
                    try:
                        out.append(json.loads(line))
                    except ValueError:   # 쓰다 끊긴 마지막 줄 등은 건너뛴다
                        continue
        except OSError:
            pass
        return out


timeline = Timeline()


@app.get("/api/timeline/days", dependencies=[Depends(require_read)])
async def timeline_days() -> dict:
    return {"days": Timeline.days()}


@app.get("/api/timeline", dependencies=[Depends(require_read)])
async def timeline_day(request: Request, date: str = "") -> Response:
    day = date or time.strftime("%Y-%m-%d")
    if not _DAY.match(day):
        raise HTTPException(400, "date 는 YYYY-MM-DD")
    body = json.dumps({"date": day, "sec": TIMELINE_SEC, "frames": Timeline.frames(day)}, ensure_ascii=False, separators=(",", ":")).encode()
    headers = {"Cache-Control": "no-cache"}
    if "gzip" in request.headers.get("accept-encoding", "") and len(body) > 2048:   # 하루치는 수 MB 라 줄여 보낸다
        body, headers["Content-Encoding"] = gzip.compress(body, 5), "gzip"
    return Response(body, media_type="application/json", headers=headers)


@app.get("/api/stats", dependencies=[Depends(require_read)])
async def get_stats(days: int = 7) -> dict:
    return stats.summary(max(1, min(days, 90)))


class AtlasPut(BaseModel):
    groups: list[Annotated[str, Field(min_length=1, max_length=24)]] = Field(max_length=atlas_mod.MAX_GROUPS)
    projects: dict[Annotated[str, Field(min_length=1, max_length=80)], Annotated[str, Field(max_length=24)]] = Field(default={}, max_length=500)


class AtlasWork(BaseModel):
    host: str = Field(min_length=1, max_length=40)
    session: str = Field(min_length=1, max_length=128)
    work: Literal["", "feature", "fix", "refactor", "research", "docs", "test", "ops", "other"]


@app.get("/api/atlas", dependencies=[Depends(require_read)])
async def get_atlas() -> dict:
    """관리 화면용: 묶음, 프로젝트 배정(누가 정했는지), 아는 프로젝트 전부."""
    return atlas.detail()


@app.put("/api/atlas", dependencies=[Depends(require_write)])
async def put_atlas(b: AtlasPut) -> dict:
    """묶음 순서·이름과 프로젝트 배정을 통째로 바꾼다(묶음이 빈 프로젝트는 배정을 지운다)."""
    try:
        atlas.put(b.groups, b.projects)
    except ValueError as e:
        raise HTTPException(422, str(e)) from None
    await hub.bump()
    return atlas.detail()


@app.put("/api/atlas/work", dependencies=[Depends(require_write)])
async def put_atlas_work(b: AtlasWork) -> dict:
    """세션의 작업 종류를 사람이 고른다(빈 값 = 자동으로 되돌림)."""
    atlas.set_work(b.host, b.session, b.work)
    await hub.bump()
    return {"ok": True}


@app.post("/api/atlas/ai", dependencies=[Depends(require_write)])
async def post_atlas_ai() -> dict:
    """「AI로 정리」: 허브 컴퓨터의 Claude CLI 로 묶음 초안과 세션의 작업 종류를 만든다. 뒤에서 돌고 진행은 상태(atlas.ai)에 실린다."""
    if not atlas.ready():
        raise HTTPException(503, "허브 컴퓨터에서 Claude CLI 를 찾지 못했다(OFFICE_CLAUDE_BIN 으로 위치를 알려 줄 수 있다)")
    if not atlas.start():
        raise HTTPException(409, "이미 정리하는 중이다")
    await hub.bump()
    return {"ok": True}


@app.get("/api/config", dependencies=[Depends(require_read)])
async def get_config() -> dict:
    return hub.config


@app.put("/api/config", dependencies=[Depends(require_write)])
async def put_config(cfg: Config, force: bool = False) -> dict:
    try:
        cfg.check()
    except ValueError as e:
        raise HTTPException(400, str(e))
    cur = hub.config.get("rev", 0)
    if cfg.rev != cur and not force:
        raise HTTPException(409, "다른 곳에서 설정을 바꿨다(판이 다르다). 새로 불러온 뒤 다시 저장한다")
    cfg.rev = cur + 1
    hub.config = cfg.model_dump()
    save_config(hub.config)
    await hub.bump()
    return hub.config


@app.post("/api/config/reset", dependencies=[Depends(require_write)])
async def reset_config() -> dict:
    hub.config = {**default_config(), "rev": hub.config.get("rev", 0) + 1}
    save_config(hub.config)
    await hub.bump()
    return hub.config


# ---------- 캐릭터 이미지 ----------

_MAGIC = [
    (b"\x89PNG\r\n\x1a\n", "png", "image/png"),
    (b"\xff\xd8\xff", "jpg", "image/jpeg"),
    (b"GIF87a", "gif", "image/gif"),
    (b"GIF89a", "gif", "image/gif"),
]
_TYPES = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}


def _sniff(data: bytes) -> str | None:
    # 확장자·Content-Type 을 믿지 않고 바이트로 판정한다. SVG 는 스크립트가 들어갈 수 있어 받지 않는다.
    for sig, ext, _ in _MAGIC:
        if data.startswith(sig):
            return ext
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


@app.post("/api/assets", dependencies=[Depends(require_write)])
async def upload_asset(request: Request) -> dict:
    data = await request.body()
    if not data or len(data) > MAX_ASSET_BYTES:
        raise HTTPException(400, "이미지는 2MB 이하여야 한다")
    ext = _sniff(data)
    if not ext:
        raise HTTPException(400, "PNG·JPG·GIF·WEBP 만 받는다")
    ASSETS.mkdir(parents=True, exist_ok=True)
    name = f"{hashlib.sha256(data).hexdigest()[:16]}.{ext}"
    path = ASSETS / name
    if not path.exists():
        path.write_bytes(data)
    return {"name": name, "url": f"/assets/{name}"}


@app.get("/api/assets", dependencies=[Depends(require_read)])
async def list_assets() -> list[dict]:
    if not ASSETS.is_dir():
        return []
    used = _used_assets()
    return [{"name": p.name, "url": f"/assets/{p.name}", "bytes": p.stat().st_size, "used": p.name in used}
            for p in sorted(ASSETS.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)
            if p.suffix[1:] in _TYPES]


def _used_assets() -> set[str]:
    used = set()
    for c in hub.config.get("characters", []):
        used.add(c.get("image", ""))
        used.update(s.get("image", "") for s in c.get("states", {}).values())
        used.update(f for fr in c.get("walk", {}).values() for f in fr)
    return used - {""}


@app.delete("/api/assets/{name}", dependencies=[Depends(require_write)])
async def delete_asset(name: str) -> dict:
    if not re.fullmatch(r"[0-9a-f]{16}\.(png|jpg|gif|webp)", name):
        raise HTTPException(404)
    if name in _used_assets():
        raise HTTPException(409, "캐릭터가 쓰고 있는 이미지다")
    (ASSETS / name).unlink(missing_ok=True)
    return {"ok": True}


@app.get("/assets/{name}")
async def get_asset(name: str):
    path = asset_path(name)
    if not path:
        return JSONResponse({"detail": "없음"}, status_code=404)
    return FileResponse(path, media_type=_TYPES[name.rsplit(".", 1)[1]],
                        headers={"X-Content-Type-Options": "nosniff",
                                 "Cache-Control": "public, max-age=31536000, immutable"})


if __name__ == "__main__":
    import argparse

    import uvicorn

    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default=os.environ.get("OFFICE_BIND") or "127.0.0.1")
    ap.add_argument("--port", type=int, default=int(os.environ.get("OFFICE_PORT") or 3006))
    ap.add_argument("--log", help="출력을 이 파일에 이어 쓴다(1MB 넘으면 시작할 때 비움, 맨 위 _early_log 가 처리)")
    args = ap.parse_args()
    # 열린 SSE·롱폴링 연결을 GRACEFUL_SEC 만 기다리고 끝낸다(Dockerfile CMD 의 --timeout-graceful-shutdown 과 같은 값)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning", timeout_graceful_shutdown=GRACEFUL_SEC)
