"""텔레그램 다리: 휴대폰 텔레그램으로 세션 알림을 받고, 세션 하나를 붙여 텔레그램에서 대화한다.

- 봇 토큰은 .env 의 OFFICE_TELEGRAM_TOKEN 에만 둔다(화면 설정은 누구나 읽으므로 거기에 두지 않는다).
- 허브가 텔레그램에 먼저 묻는 롱 폴링(getUpdates)이라 허브를 인터넷에 열지 않아도 된다(tailnet 안 그대로).
- 연결은 관리 화면에서 받은 6자리 코드를 봇에게 보낸 개인 채팅만. 연결된 채팅 목록은 data/telegram.json(공개되지 않음).
- 연결된 채팅마다: 알림(승인 대기·오래 걸린 일의 완료·막힘), 세션 하나를 '붙여' 보낸 글을 그 세션에 전달하고
  그 세션의 매 턴 마지막 답을 받는다(수집기가 붙인 세션의 답만 /api/telegram/relay 로 따로 보낸다).
- 폴링과 보내기는 각자 데몬 스레드에서 돈다 — 허브를 끌 때 25초짜리 롱 폴링을 기다리지 않고, 화면 갱신도 막지 않는다.
"""
from __future__ import annotations

import asyncio
import collections
import hashlib
import json
import os
import queue
import re
import secrets
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

API = "https://api.telegram.org"
PAIR_SEC = 600          # 연결 코드가 유효한 시간
POLL_SEC = 25           # getUpdates 롱 폴링
TEXT_MAX = 4000         # 텔레그램 한 메시지 상한(4096)보다 조금 작게
REPLY_PART = 3500       # 답을 나누는 크기(서식 태그·이스케이프로 늘어날 몫을 남긴다)
NUDGE_SEC = 300         # 연결 안 된 채팅에 안내를 다시 보내기까지
APPROVAL_DELAY_SEC = 3  # 승인 대기를 보고 알림을 보내기까지 — 그사이 승인 훅 요청이 오면 단추를 붙인다
ACTIVE = {"working", "thinking", "shell", "approval", "waiting"}
NOTIFY_KINDS = ("approval", "done", "stalled")
DIGEST_LINES = 20       # 요약 한 건에 적는 세션 수(넘으면 '외 n개')
STATUS_N = 12           # /status 가 보여 줄 세션 수(/status all 은 전부)

# 텔레그램으로 보내는 글. 관리 화면 언어가 en 이면 영어, 아니면 한국어
STR = {
    "ko": {
        "help": "claude-office 봇입니다.\n/status 세션 목록(번호, 바로 받는 세션이 위) · /status all 전부\n/use 번호  그 세션을 이 채팅에 붙이기 — 이후 보내는 글이 그 세션으로 가고, 답이 여기로 옵니다\n/todo 남은 일(나를 기다리는 세션·남은 할 일) 한눈에\n/more 붙인 세션의 마지막 답 전체 보기\n/stop 붙인 세션 떼기\n/mute · /unmute 알림 끄기·켜기\n/unlink 이 채팅 연결 끊기\n알림에 답장하면 그 세션으로 보냅니다.",
        "linked": "연결했습니다: {name}\n",
        "need_code": "연결되지 않은 채팅입니다. claude-office 관리 화면의 「텔레그램」에서 연결 코드를 받아 이 채팅에 보내세요.",
        "private_only": "개인 채팅에서만 연결할 수 있습니다.",
        "no_sessions": "지금 보이는 세션이 없습니다.",
        "list_head": "세션 목록 — /use 번호 로 붙입니다(바로 받는 세션이 위)",
        "list_more": "… 외 {n}개 — /status all 로 전부",
        "legend_bypass": "⚠ 권한 건너뛰기 모드 — 보낸 글이 그 컴퓨터 터미널의 승인을 기다립니다",
        "legend_nomsg": "🚫 메시지를 받지 않는 컴퓨터(수집기 CLAUDE_OFFICE_MESSAGES)",
        "legend_tg": "📨 텔레그램 전용 세션 — 권한 건너뛰기여도 글을 바로 받습니다",
        "bound_bypass": "\n⚠ 이 세션은 권한 건너뛰기 모드라, 여기서 보낸 글이 그 컴퓨터 터미널에서 승인을 기다립니다(5분 안에 안 하면 버려짐). 밖에서 쓰려면 바로 받는 세션을 고르거나, 텔레그램 전용 세션을 띄웁니다: sh scripts/telegram-session.sh <폴더> (claude --settings '{\"crossSessionInbound\":\"accept\"}' 로 그 세션만 바로 받음).",
        "ago_m": "{n}분 전", "ago_h": "{n}시간 전", "ago_d": "{n}일 전", "now": "방금",
        "bad_number": "번호가 맞지 않습니다. /status 로 목록을 다시 보세요.",
        "bad_more": "목록에 없는 세션은 /status all 로 전부 본 뒤 고릅니다.",
        "bound": "이제 이 채팅의 글은 「{title}」({host})로 갑니다. 그 세션의 답이 여기로 옵니다.",
        "bound_no_msg": "\n(주의: 그 컴퓨터가 메시지를 받지 않습니다 — 수집기 .env 의 CLAUDE_OFFICE_MESSAGES=on 과 관리 화면 '메시지 보내기'를 켜세요)",
        "unbound": "세션을 뗐습니다. 알림은 계속 옵니다.",
        "no_more": "아직 받은 답이 없습니다.",
        "todo_head": "남은 일 — 나를 기다리는 세션부터(/use 번호 로 붙이기)",
        "todo_none": "남은 일이 없습니다. 할 일을 다 마쳤고 나를 기다리는 세션도 없어요.",
        "todo_ask": "물어보고 멈춤", "todo_appr": "승인 대기", "todo_stall": "막힘", "todo_n": "할 일 {d}/{n}",
        "no_target": "붙인 세션이 없습니다. /status 로 목록을 보고 /use 번호 로 붙이거나, 알림에 답장하세요.",
        "send_fail": "보내지 못했습니다: {err}",
        "text_only": "글만 보낼 수 있습니다.",
        "muted": "알림을 껐습니다(붙인 세션의 답은 계속 옵니다).",
        "unmuted": "알림을 켰습니다.",
        "unlinked": "연결을 끊었습니다.",
        "approval": "✋ 승인 대기 · {project}",
        "done": "✅ {project}",
        "stalled": "⏳ 막힘 · {project}",
        "digest_head": "📋 최근 {span} 요약", "digest_done": "완료 {n}건", "digest_stalled": "막힘 {n}건",
        "digest_turns": "{n}회", "digest_more": "… 외 {n}개",
        "allow": "✅ 이번만 허용", "deny": "❌ 거절",
        "decided_allow": "→ 허용했습니다", "decided_deny": "→ 거절했습니다",
        "decide_fail": "처리하지 못했습니다: {err}",
        "approvals_off": "텔레그램 승인이 꺼져 있습니다(관리 화면)",
        "gone": "세션이 보이지 않습니다",
        "kind": {"working": "근무", "thinking": "고민", "shell": "셸", "approval": "승인", "waiting": "대기", "idle": "휴식"},
        "min": "{n}분", "sec": "{n}초", "hour": "{h}시간 {m}분",
    },
    "en": {
        "help": "claude-office bot.\n/status list sessions (numbered, ready-to-receive first) · /status all for all\n/use N  attach that session to this chat — what you send goes to it, and its replies come here\n/todo what's left (sessions waiting on you, remaining todos)\n/more show the attached session's last reply in full\n/stop detach\n/mute · /unmute notifications\n/unlink disconnect this chat\nReply to a notification to message that session.",
        "linked": "Linked: {name}\n",
        "need_code": "This chat isn't linked. Get a link code from 「Telegram」 on the claude-office admin page and send it here.",
        "private_only": "Only private chats can be linked.",
        "no_sessions": "No sessions right now.",
        "list_head": "Sessions — attach with /use N (ready-to-receive first)",
        "list_more": "… {n} more — /status all for all",
        "legend_bypass": "⚠ bypass-permissions mode — messages wait for approval in that computer's terminal",
        "legend_nomsg": "🚫 that computer doesn't accept messages (collector CLAUDE_OFFICE_MESSAGES)",
        "legend_tg": "📨 Telegram session — accepts messages directly even in bypass mode",
        "bound_bypass": "\n⚠ This session runs in bypass-permissions mode, so messages from here wait for approval in its terminal (dropped after 5 minutes). To use it remotely, pick a ready-to-receive session or start a Telegram session: sh scripts/telegram-session.sh <folder> (claude --settings '{\"crossSessionInbound\":\"accept\"}' — only that session accepts directly).",
        "ago_m": "{n}m ago", "ago_h": "{n}h ago", "ago_d": "{n}d ago", "now": "now",
        "bad_number": "No such number. Send /status to see the list again.",
        "bad_more": "For sessions not listed, send /status all first.",
        "bound": "This chat now talks to “{title}” ({host}). Its replies will come here.",
        "bound_no_msg": "\n(Note: that computer doesn't accept messages — set CLAUDE_OFFICE_MESSAGES=on in its collector .env and enable messaging on the admin page)",
        "unbound": "Detached. Notifications continue.",
        "no_more": "No reply yet.",
        "todo_head": "What's left — sessions waiting on you first (attach with /use N)",
        "todo_none": "Nothing left. All todos are done and no session is waiting on you.",
        "todo_ask": "asked you", "todo_appr": "approval", "todo_stall": "stuck", "todo_n": "todo {d}/{n}",
        "no_target": "No session attached. Send /status and /use N, or reply to a notification.",
        "send_fail": "Couldn't send: {err}",
        "text_only": "Only text can be sent.",
        "muted": "Notifications off (replies from the attached session still come).",
        "unmuted": "Notifications on.",
        "unlinked": "Disconnected.",
        "approval": "✋ Approval · {project}",
        "done": "✅ {project}",
        "stalled": "⏳ Stuck · {project}",
        "digest_head": "📋 Last {span}", "digest_done": "{n} done", "digest_stalled": "{n} stuck",
        "digest_turns": "{n} turns", "digest_more": "… {n} more",
        "allow": "✅ Allow once", "deny": "❌ Deny",
        "decided_allow": "→ Allowed", "decided_deny": "→ Denied",
        "decide_fail": "Couldn't do that: {err}",
        "approvals_off": "Telegram approvals are off (admin page)",
        "gone": "Session not found",
        "kind": {"working": "working", "thinking": "thinking", "shell": "shell", "approval": "approval", "waiting": "waiting", "idle": "idle"},
        "min": "{n}m", "sec": "{n}s", "hour": "{h}h {m}m",
    },
}

_CODE = re.compile(r"^(?:/start\s+)?(\d{6})$")
_CMD = re.compile(r"^/([a-z]+)(?:@\w+)?(?:\s+(.*))?$", re.S)


def chat_key(chat) -> str:
    """화면·설정에 보일 채팅 표시(채팅 id 원문은 공개 상태에 싣지 않는다)."""
    return hashlib.sha256(f"tg:{chat}".encode()).hexdigest()[:10]


def split_text(text: str, n: int = TEXT_MAX) -> list[str]:
    """긴 답을 텔레그램 한 메시지 크기로 나눈다. 되도록 줄바꿈에서 자른다."""
    out, text = [], text.strip()
    while len(text) > n:
        cut = text.rfind("\n", n // 2, n)
        cut = cut if cut > 0 else n
        out.append(text[:cut].rstrip())
        text = text[cut:].lstrip("\n")
    if text:
        out.append(text)
    return out


def _esc(t: str) -> str:
    return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _inline(t: str) -> str:
    """한 줄 안의 마크다운: `코드`, **굵게**, [글](주소). 나머지는 그대로(이스케이프만)."""
    out = []
    for i, seg in enumerate(re.split(r"`([^`\n]+)`", t)):
        if i % 2:
            out.append(f"<code>{_esc(seg)}</code>")
            continue
        seg = _esc(seg)
        seg = re.sub(r"\*\*(?=\S)(.+?)(?<=\S)\*\*", r"<b>\1</b>", seg)
        seg = re.sub(r"\[([^\]\n]+)\]\((https?://[^)\s\"]+)\)", r'<a href="\2">\1</a>', seg)
        out.append(seg)
    return "".join(out)


def md_to_html(md: str) -> str:
    """Claude 답의 마크다운을 텔레그램 HTML 로(굵게·코드·코드 묶음·제목·글머리표·링크). 표 등 나머지는 글 그대로."""
    out, code, in_code = [], [], False
    for line in md.split("\n"):
        if line.lstrip().startswith("```"):
            if in_code:
                out.append(f"<pre>{_esc(chr(10).join(code))}</pre>")
                code = []
            in_code = not in_code
            continue
        if in_code:
            code.append(line)
            continue
        h = re.match(r"^\s{0,3}#{1,6}\s+(.*)$", line)
        if h:
            out.append(f"<b>{_inline(h.group(1))}</b>")
            continue
        li = re.match(r"^(\s*)[-*]\s+(.*)$", line)
        out.append(f"{li.group(1)}• {_inline(li.group(2))}" if li else _inline(line))
    if in_code:   # 나눠 보낸 조각이 코드 묶음 중간에서 끝났다
        out.append(f"<pre>{_esc(chr(10).join(code))}</pre>")
    return "\n".join(out)


def first_line(md: str, n: int = 60) -> str:
    """답의 첫 문장(마크다운 기호를 걷고 n자까지) — 한 줄 답장용."""
    for line in md.splitlines():
        if re.match(r"^\s{0,3}#{1,6}\s", line):   # 제목 줄('## 결과')은 건너뛰고 첫 내용 줄을 쓴다
            continue
        t = re.sub(r"^\s*([-*]\s+|\d+[.)]\s+|>\s*)", "", line)
        t = re.sub(r"[*_`]+", "", t).strip()
        if t and not t.startswith("```"):
            m = re.search(r"^(.+?[.!?。]|.+?(?:요|다)\.)(\s|$)", t)
            t = m.group(1) if m else t
            return t if len(t) <= n else t[: n - 1].rstrip() + "…"
    return ""


class Bridge:
    """ops: 허브 쪽 동작을 모은 객체(app.py 의 _TgOps). agents()·config()·send()·decide()·pending()·bump()."""

    def __init__(self, token: str, path: Path, ops, call=None):
        self.token = (token or "").strip()
        self.path = path
        self.ops = ops
        self.call = call or self._http
        self.inline = False      # 시험용: 보내기를 스레드 큐 대신 바로
        self.data = self._load()
        self.pair: dict | None = None
        self.bot = ""
        self.error = ""
        self.ok_at = 0.0
        self.prev: dict[str, dict] = {}      # "host/세션" -> {kind, activeSince, stalled}
        self.seen_hosts: set[str] = set()
        self.lists: dict[int, list] = {}     # 채팅 -> 마지막 /status 목록 [(host, 세션)]
        self.reply_to: dict[tuple, tuple] = {}   # (채팅, 알림 메시지 id) -> (host, 세션)
        self.outbox: dict[str, tuple] = {}   # 허브 메시지 id -> (채팅, 텔레그램 메시지 id)
        self.relayed: collections.deque = collections.deque(maxlen=400)
        self.last_reply: dict[int, tuple] = {}   # 채팅 -> (제목, 마지막 답 전문) — /more 로 전체를 보낸다
        self.nudged: dict[int, float] = {}
        self.digest: dict[str, list] = {}    # 연결 id -> 모아 둔 알림(완료·막힘). 주기가 차면 요약 한 건으로 보낸다
        self.log: collections.deque = collections.deque(maxlen=30)
        self._q: queue.Queue = queue.Queue()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stop = threading.Event()

    # ---------- 저장 ----------
    def _load(self) -> dict:
        try:
            d = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(d, dict) and isinstance(d.get("links"), list):
                d.setdefault("offset", 0)
                return d
        except (OSError, ValueError):
            pass
        return {"offset": 0, "links": []}

    def save(self) -> None:
        tmp = self.path.with_suffix(".tmp")
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(json.dumps(self.data, ensure_ascii=False, indent=1), encoding="utf-8")
            os.replace(tmp, self.path)
            try:
                os.chmod(self.path, 0o600)
            except OSError:
                pass
        except OSError as e:
            print(time.strftime("%Y-%m-%d %H:%M:%S"), "텔레그램 연결 목록을 저장하지 못함:", repr(e), flush=True)

    # ---------- 바깥에 보이는 것 ----------
    @property
    def enabled(self) -> bool:
        return bool(self.token)

    def link(self, chat) -> dict | None:
        return next((x for x in self.data["links"] if x["chat"] == chat), None)

    def link_by_id(self, lid: str) -> dict | None:
        return next((x for x in self.data["links"] if x["id"] == lid), None)

    def snapshot(self) -> dict:
        if not self.enabled:
            return {"enabled": False}
        return {"enabled": True, "bot": self.bot, "error": self.error, "ok": bool(self.ok_at) and not self.error,
                "pairing": bool(self.pair and self.pair["until"] > time.time()),
                "links": [{"id": x["id"], "name": x["name"], "muted": bool(x.get("muted")), "bind": x.get("bind"),
                           "filter": x.get("filter") or {}} for x in self.data["links"]],
                "log": list(self.log)[-20:]}

    def relay_for(self, host: str) -> dict:
        """수집기에게: 이 컴퓨터에서 답을 텔레그램으로 보낼 세션 → 붙인 시각."""
        if not self.enabled or not self.ops.config().get("telegram", {}).get("replies", True):
            return {}
        out = {}
        for x in self.data["links"]:
            b = x.get("bind")
            if b and b.get("host") == host:
                out[b["session"]] = min(out.get(b["session"], b["at"]), b["at"])
        return out

    def new_code(self) -> dict:
        self.pair = {"code": f"{secrets.randbelow(10 ** 6):06d}", "until": time.time() + PAIR_SEC}
        return {"code": self.pair["code"], "until": self.pair["until"], "bot": self.bot}

    def _s(self) -> dict:
        return STR["en"] if self.ops.config().get("language") == "en" else STR["ko"]

    def _note(self, dir_: str, who: str, kind: str, text: str = "", session: str = "") -> None:
        self.log.append({"ts": time.time(), "dir": dir_, "who": who[:24], "kind": kind, "text": text[:80], "session": session})

    # ---------- 텔레그램 API ----------
    def _http(self, method: str, params: dict):
        timeout = POLL_SEC + 10 if method == "getUpdates" else 15
        req = urllib.request.Request(f"{API}/bot{self.token}/{method}", data=json.dumps(params).encode(),
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                body = json.load(r)
        except urllib.error.HTTPError as e:   # 텔레그램은 오류도 JSON 으로 준다(429 의 retry_after 등)
            try:
                body = json.load(e)
            except ValueError:
                raise e from None
        if not body.get("ok"):
            raise TgError(body.get("error_code") or 0, body.get("description") or "", (body.get("parameters") or {}).get("retry_after"))
        return body.get("result")

    def send(self, chat, text: str, after=None, **extra) -> None:
        """보내기를 큐에 넣는다. after(result) 는 보낸 뒤 보내기 스레드에서 불린다(메시지 id 를 기억하려고)."""
        self.enqueue("sendMessage", {"chat_id": chat, "text": text[:4096], "disable_web_page_preview": True, **extra}, after)

    def enqueue(self, method: str, params: dict, after=None) -> None:
        if self.inline:
            self._do(method, params, after)
        else:
            self._q.put((method, params, after))

    def _do(self, method, params, after) -> None:
        plain = params.get("_plain")
        params = {k: v for k, v in params.items() if k != "_plain"}
        for _ in range(3):
            try:
                res = self.call(method, params)
                if after:
                    after(res)
                return
            except TgError as e:
                if e.code == 429 and e.retry_after:
                    time.sleep(min(float(e.retry_after), 30))
                    continue
                if e.code == 400 and params.get("parse_mode") and plain is not None:
                    # 서식이 깨졌다고 받지 않으면(태그 짝 등) 서식 없이 원문으로 다시
                    params = {**{k: v for k, v in params.items() if k != "parse_mode"}, "text": plain[:4096]}
                    plain = None
                    continue
                if method not in ("setMessageReaction",):   # 반응 표시는 실패해도 조용히
                    print(time.strftime("%Y-%m-%d %H:%M:%S"), "텔레그램", method, "실패:", e, flush=True)
                return
            except Exception as e:   # 네트워크 끊김 등 — 잠깐 쉬고 다시
                print(time.strftime("%Y-%m-%d %H:%M:%S"), "텔레그램", method, "실패:", repr(e), flush=True)
                time.sleep(2)

    def _sender(self) -> None:
        while not self._stop.is_set():
            try:
                item = self._q.get(timeout=1)
            except queue.Empty:
                continue
            self._do(*item)
            time.sleep(0.05)

    def _poller(self) -> None:
        back = 5.0
        while not self._stop.is_set():
            try:
                if not self.bot:
                    me = self.call("getMe", {}) or {}
                    self.bot = me.get("username") or ""
                ups = self.call("getUpdates", {"offset": self.data.get("offset", 0), "timeout": POLL_SEC,
                                               "allowed_updates": ["message", "callback_query"]})
                self.error, self.ok_at, back = "", time.time(), 5.0
                for u in ups or []:
                    self.data["offset"] = max(self.data.get("offset", 0), int(u.get("update_id", 0)) + 1)
                    if self._loop:
                        fut = asyncio.run_coroutine_threadsafe(self.handle(u), self._loop)
                        try:
                            fut.result(timeout=30)
                        except Exception as e:
                            print(time.strftime("%Y-%m-%d %H:%M:%S"), "텔레그램 처리 오류:", repr(e), flush=True)
                if ups:
                    self.save()
            except TgError as e:
                self.error = f"{e.code} {e.desc}"[:120]
                if e.code == 409:   # 웹훅이 걸려 있으면 롱 폴링이 막힌다 — 한 번 지운다
                    try:
                        self.call("deleteWebhook", {})
                    except Exception:
                        pass
                wait = 600 if e.code == 401 else back   # 토큰이 틀렸으면 10분마다만
                print(time.strftime("%Y-%m-%d %H:%M:%S"), "텔레그램 연결 실패:", self.error, flush=True)
                self._stop.wait(wait)
                back = min(back * 2, 60)
            except Exception as e:
                self.error = repr(e)[:120]
                self._stop.wait(back)
                back = min(back * 2, 60)

    def start(self, loop: asyncio.AbstractEventLoop) -> None:
        if not self.enabled:
            return
        self._loop = loop
        threading.Thread(target=self._poller, name="telegram-poll", daemon=True).start()
        threading.Thread(target=self._sender, name="telegram-send", daemon=True).start()

    def stop(self) -> None:
        self._stop.set()

    # ---------- 받은 것 처리 ----------
    async def handle(self, u: dict) -> None:
        if u.get("callback_query"):
            await self._callback(u["callback_query"])
            return
        m = u.get("message")
        if not isinstance(m, dict):
            return
        chat = (m.get("chat") or {}).get("id")
        if chat is None:
            return
        s = self._s()
        text = (m.get("text") or "").strip()
        link = self.link(chat)
        if link is None:
            await self._unlinked(m, chat, text, s)
            return
        if not text:
            self.send(chat, s["text_only"])
            return
        cm = _CMD.match(text)
        if cm:
            await self._command(link, chat, cm.group(1), (cm.group(2) or "").strip(), s)
            return
        target = None
        rt = m.get("reply_to_message")
        if isinstance(rt, dict):
            target = self.reply_to.get((chat, rt.get("message_id")))
        if not target and link.get("bind"):
            target = (link["bind"]["host"], link["bind"]["session"])
        if not target:
            self.send(chat, s["no_target"])
            return
        mid, err = await self.ops.send(target[0], target[1], text)
        self._note("in", link["name"], "msg", text, target[1])
        if err:
            self.send(chat, s["send_fail"].format(err=err), reply_to_message_id=m.get("message_id"))
        else:
            self.outbox[mid] = (chat, m.get("message_id"))
            if len(self.outbox) > 200:
                for k in list(self.outbox)[:100]:
                    del self.outbox[k]
            self.enqueue("setMessageReaction", {"chat_id": chat, "message_id": m.get("message_id"),
                                                "reaction": [{"type": "emoji", "emoji": "👀"}]})
        await self.ops.bump()

    async def _unlinked(self, m: dict, chat, text: str, s: dict) -> None:
        cm = _CODE.match(text)
        if cm and self.pair and self.pair["until"] > time.time() and secrets.compare_digest(cm.group(1), self.pair["code"]):
            if (m.get("chat") or {}).get("type") != "private":
                self.send(chat, s["private_only"])
                return
            fr = m.get("from") or {}
            name = (fr.get("first_name") or fr.get("username") or "Telegram")[:24]
            self.data["links"].append({"id": chat_key(chat), "chat": chat, "name": name, "since": time.time(),
                                       "muted": False, "filter": {}, "bind": None})
            self.pair = None
            self.save()
            self._note("in", name, "link")
            self.send(chat, s["linked"].format(name=name) + s["help"])
            await self.ops.bump()
            return
        if time.time() - self.nudged.get(chat, 0) > NUDGE_SEC:   # 모르는 채팅에는 안내를 가끔만
            self.nudged[chat] = time.time()
            self.send(chat, s["need_code"])

    @staticmethod
    def ready(a: dict) -> bool:
        """텔레그램에서 보낸 글을 바로 받는 세션: 메시지를 받는 컴퓨터이고, 권한 건너뛰기 모드가 아니다
        (그 모드는 Claude Code 규칙상 다른 곳에서 온 메시지를 터미널 승인 뒤에만 넣는다)."""
        ib = a.get("inbound") or ""   # 그 세션의 crossSessionInbound(수집기가 실행 인자·설정 파일에서 읽음)
        return bool(a.get("canMessage")) and (ib == "accept" or (not ib and a.get("mode") != "bypassPermissions"))

    def _sessions(self, limit: int = 40) -> list[dict]:
        """붙일 후보: 바로 받는 세션 → 일하는 세션 → 최근에 움직인 세션 순."""
        ag = self.ops.agents()
        return sorted(ag, key=lambda a: (not self.ready(a), a.get("kind") == "idle", -(a.get("lastActivity") or 0)))[:limit]

    def _ago(self, ts, s: dict) -> str:
        sec = time.time() - (ts or time.time())
        if sec < 60:
            return s["now"]
        if sec < 3600:
            return s["ago_m"].format(n=int(sec // 60))
        if sec < 86400:
            return s["ago_h"].format(n=int(sec // 3600))
        return s["ago_d"].format(n=int(sec // 86400))

    async def _command(self, link: dict, chat, cmd: str, arg: str, s: dict) -> None:
        if cmd in ("start", "help"):
            self.send(chat, s["help"])
        elif cmd in ("status", "list", "sessions"):
            every = self._sessions()
            ag = every if arg == "all" else every[:STATUS_N]
            self.lists[chat] = [(a["host"], a["id"]) for a in ag]   # /use 번호는 방금 보여 준 목록에서만(안 보인 번호에 붙지 않게)
            if not ag:
                self.send(chat, s["no_sessions"])
                return
            b = link.get("bind") or {}
            hosts = {a["host"] for a in every}
            lines = [s["list_head"]]
            for i, a in enumerate(ag, 1):
                mark = "📎 " if b.get("session") == a["id"] and b.get("host") == a["host"] else ""
                warn = "" if self.ready(a) else (" ⚠" if a.get("canMessage") else " 🚫")
                if a.get("inbound") == "accept" and a.get("mode") == "bypassPermissions":
                    warn = " 📨"   # 권한 건너뛰기지만 메시지를 바로 받게 해 둔 세션(텔레그램 전용 세션)
                kind = s["kind"].get(a.get("kind"), a.get("kind", ""))
                when = kind if a.get("kind") != "idle" else f"{kind} · {self._ago(a.get('lastActivity'), s)}"
                where = f" @{a['host']}" if len(hosts) > 1 else ""
                lines.append(f"{i}. {mark}{a.get('project', '')} · {(a.get('title') or a.get('name') or '')[:36]} · {when}{where}{warn}")
            if len(ag) < len(every):
                lines.append(s["list_more"].format(n=len(every) - len(ag)))
            if any(a.get("inbound") == "accept" and a.get("mode") == "bypassPermissions" for a in ag):
                lines.append(s["legend_tg"])
            if any(not self.ready(a) and a.get("canMessage") for a in ag):
                lines.append(s["legend_bypass"])
            if any(not a.get("canMessage") for a in ag):
                lines.append(s["legend_nomsg"])
            self.send(chat, "\n".join(lines))
        elif cmd == "use":
            lst = self.lists.get(chat) or [(a["host"], a["id"]) for a in self._sessions()[:STATUS_N]]
            try:
                n = int(arg)
                if n < 1:
                    raise IndexError
                host, sid = lst[n - 1]
            except (ValueError, IndexError):
                self.send(chat, s["bad_number"] + (" " + s["bad_more"] if len(lst) < len(self._sessions()) else ""))
                return
            await self.bind(link, host, sid)
        elif cmd in ("todo", "left"):
            self._todo(link, chat, s)
        elif cmd == "more":
            t = self.last_reply.get(chat)
            if not t:
                self.send(chat, s["no_more"])
                return
            title, text = t
            for i, part in enumerate(split_text(text, REPLY_PART)):
                self.send(chat, (f"💬 <b>{_esc(title)}</b>\n" if i == 0 else "") + md_to_html(part), parse_mode="HTML",
                          _plain=(f"💬 {title}\n" if i == 0 else "") + part)
        elif cmd == "stop":
            link["bind"] = None
            self.save()
            self.send(chat, s["unbound"])
        elif cmd in ("mute", "unmute"):
            link["muted"] = cmd == "mute"
            self.save()
            self.send(chat, s["muted" if link["muted"] else "unmuted"])
        elif cmd == "unlink":
            self.data["links"] = [x for x in self.data["links"] if x is not link]
            self.save()
            self.send(chat, s["unlinked"])
        else:
            self.send(chat, s["help"])
        await self.ops.bump()

    def _todo(self, link: dict, chat, s: dict) -> None:
        """남은 일 요약: 나를 기다리는 세션(승인·질문·막힘) → 할 일이 남은 세션. 번호는 /use 로 바로 붙일 수 있다."""
        rows = []
        for a in self.ops.agents():
            left = [x for x in a.get("todos") or [] if x.get("st") != "completed"]
            mark = "✋" if a.get("kind") == "approval" else "❓" if a.get("asks") and a.get("kind") == "idle" else "⏳" if a.get("stalled") else ""
            if not mark and not left:
                continue
            rows.append(({"✋": 0, "❓": 1, "⏳": 2}.get(mark, 3), -len(left), mark or "📝", a, left))   # 승인 → 질문 → 막힘 → 할 일
        if not rows:
            self.send(chat, s["todo_none"])
            return
        rows.sort(key=lambda r: (r[0], r[1]))
        rows = rows[:STATUS_N]
        self.lists[chat] = [(r[3]["host"], r[3]["id"]) for r in rows]
        lines = [s["todo_head"]]
        for i, (_, _, mark, a, left) in enumerate(rows, 1):
            what = s["todo_ask"] if mark == "❓" else s["todo_appr"] if mark == "✋" else s["todo_stall"] if mark == "⏳" else ""
            todos = a.get("todos") or []
            cur = next((x for x in left if x.get("st") == "in_progress"), left[0] if left else None)
            tail = (f" · {s['todo_n'].format(d=len(todos) - len(left), n=len(todos))}" if todos else "") + (f" — ▶ {cur['s'][:40]}" if cur else "")
            lines.append(f"{i}. {mark} {a.get('project', '')} · {(a.get('title') or a.get('name') or '')[:32]}{' · ' + what if what else ''}{tail}")
        self.send(chat, "\n".join(lines))

    async def bind(self, link: dict, host: str, sid: str) -> None:
        """그 채팅에 세션을 붙인다(텔레그램 /use 와 화면의 '텔레그램에 붙이기')."""
        a = next((x for x in self.ops.agents() if x["host"] == host and x["id"] == sid), None)
        link["bind"] = {"host": host, "session": sid, "at": time.time()}
        self.save()
        s = self._s()
        title = (a or {}).get("title") or (a or {}).get("name") or sid[:8]
        self._note("out", link["name"], "bind", title, sid)
        extra = s["bound_no_msg"] if not (a or {}).get("canMessage") else "" if self.ready(a or {}) else s["bound_bypass"]
        self.send(link["chat"], s["bound"].format(title=title, host=host) + extra)
        await self.ops.bump()

    async def _callback(self, q: dict) -> None:
        chat = ((q.get("message") or {}).get("chat") or {}).get("id")
        link = self.link(chat)
        data = q.get("data") or ""
        s = self._s()
        m = re.match(r"^ap:([0-9a-f]{1,32}):(allow|deny)$", data)
        answer = ""
        if link and m:
            if not self.ops.config().get("telegram", {}).get("approvals"):
                answer = s["approvals_off"]
            else:
                err = await self.ops.decide(m.group(1), m.group(2))
                if err:
                    answer = s["decide_fail"].format(err=err)
                else:
                    answer = s["decided_" + m.group(2)]
                    msg = q.get("message") or {}
                    self.enqueue("editMessageText", {"chat_id": chat, "message_id": msg.get("message_id"),
                                                     "text": (msg.get("text") or "") + "\n\n" + answer})
                    self._note("in", link["name"], m.group(2))
        self.enqueue("answerCallbackQuery", {"callback_query_id": q.get("id"), "text": answer[:190]})

    def on_result(self, mid: str, ok: bool, err: str) -> None:
        """허브 메시지가 세션에 전달됐는지(수집기 보고) — 텔레그램에서 보낸 것이면 반응·오류로 알린다."""
        t = self.outbox.pop(mid, None)
        if not t:
            return
        chat, tmid = t
        if ok:
            self.enqueue("setMessageReaction", {"chat_id": chat, "message_id": tmid, "reaction": [{"type": "emoji", "emoji": "👌"}]})
        else:
            self.send(chat, self._s()["send_fail"].format(err=err or "?"), reply_to_message_id=tmid)

    # ---------- 알림 ----------
    def observe(self, host: str, agents: list) -> None:
        """수집기가 보낸 세션 목록을 앞 것과 견줘 알릴 일(승인 대기·완료·막힘)을 찾는다. 처음 보는 컴퓨터는 기준만 잡는다."""
        if not self.enabled or not self.data["links"]:
            self.seen_hosts.discard(host)
            return
        now = time.time()
        self.tick(now)
        first = host not in self.seen_hosts
        self.seen_hosts.add(host)
        cfg = self.ops.config().get("telegram", {})
        kinds = set(cfg.get("notify", ["approval", "done"]))
        done_sec = cfg.get("doneSec", 60)
        alive = set()
        for a in agents:
            if not isinstance(a, dict) or not a.get("id"):
                continue
            k = f"{host}/{a['id']}"
            alive.add(k)
            kind, stalled = a.get("kind", "idle"), bool(a.get("stalled"))
            p = self.prev.get(k)
            if p is None:
                self.prev[k] = {"kind": kind, "activeSince": now if kind in ACTIVE else None, "stalled": stalled}
                continue
            if not first:
                if kind == "approval" and p["kind"] != "approval" and "approval" in kinds:
                    self._later(APPROVAL_DELAY_SEC, self._notify_approval, host, a["id"])
                if kind == "idle" and p["kind"] in ACTIVE and p["activeSince"] and "done" in kinds \
                        and now - p["activeSince"] >= done_sec:
                    self.notify("done", host, a, now - p["activeSince"])
                if stalled and not p["stalled"] and "stalled" in kinds:
                    self.notify("stalled", host, a)
            if kind in ACTIVE and p["kind"] not in ACTIVE:
                p["activeSince"] = now
            elif kind not in ACTIVE:
                p["activeSince"] = None
            p["kind"], p["stalled"] = kind, stalled
        for k in [k for k in self.prev if k.startswith(host + "/") and k not in alive]:
            del self.prev[k]

    def _later(self, sec, fn, *args) -> None:
        if self._loop and self._loop.is_running() and not self.inline:
            self._loop.call_later(sec, fn, *args)
        else:
            fn(*args)

    def _notify_approval(self, host: str, sid: str) -> None:
        a = next((x for x in self.ops.agents() if x["host"] == host and x["id"] == sid), None)
        if a and a.get("kind") == "approval":
            self.notify("approval", host, a)

    def _dur(self, sec: float, s: dict) -> str:
        sec = int(sec)
        if sec < 60:
            return s["sec"].format(n=sec)
        if sec < 3600:
            return s["min"].format(n=sec // 60)
        return s["hour"].format(h=sec // 3600, m=sec % 3600 // 60)

    def _wants(self, link: dict, host: str, a: dict) -> bool:
        f = link.get("filter") or {}
        if f.get("hosts") and host not in f["hosts"]:
            return False
        acc = (a.get("account") or {}).get("id")
        return not (f.get("accounts") and acc not in f["accounts"])

    @staticmethod
    def quiet(tg: dict, now: float | None = None) -> bool:
        """지금이 방해 금지 시간인가(허브 컴퓨터 시각). 22:00~07:00 처럼 자정을 넘겨도 된다."""
        f, t = tg.get("quietFrom") or "", tg.get("quietTo") or ""
        if not f or not t or f == t:
            return False
        lt = time.localtime(time.time() if now is None else now)
        m = lt.tm_hour * 60 + lt.tm_min
        a, b = (int(x[:2]) * 60 + int(x[3:]) for x in (f, t))
        return a <= m < b if a < b else (m >= a or m < b)

    def notify(self, kind: str, host: str, a: dict, dur: float = 0) -> None:
        cfg = self.ops.config()
        tg = cfg.get("telegram", {})
        # 알림 모으기: 완료·막힘은 바로 보내지 않고 쌓아 두었다가 주기마다 요약 한 건으로(tick). 승인 대기는 사람을 기다리니 늘 바로
        batch = kind != "approval" and tg.get("digestMin", 0) > 0
        if not batch and self.quiet(tg) and kind not in tg.get("quietKeep", ["approval"]):
            return   # 방해 금지 시간 — 화면에는 그대로 보인다
        s = self._s()
        # 한 줄로: 무슨 일 · 층 · 세션 제목(basic) · 도구(승인)·걸린 시간(완료). 자세한 것은 대시보드에서
        project = a.get("project") or "?"
        parts = [s[kind].format(project=project)]
        if tg.get("detail", "basic") == "basic":
            title = a.get("title") or a.get("name") or ""
            if title:
                parts.append(title[:40])
            if kind == "approval" and a.get("tool"):
                parts.append(a["tool"][:32])
        if kind == "done":
            parts.append(self._dur(dur, s))
        lines = [" · ".join(parts)]
        rows = []
        if kind == "approval" and tg.get("approvals") and cfg.get("approvals"):
            x = self.ops.pending(host, a["id"])
            if x:   # 텔레그램에서 결정하려면 명령을 봐야 한다 — 승인 단추를 켠 경우만 미리보기를 붙인다
                if x.get("preview"):
                    lines.append(x["preview"][:600])
                rows.append([{"text": s["allow"], "callback_data": f"ap:{x['id']}:allow"},
                             {"text": s["deny"], "callback_data": f"ap:{x['id']}:deny"}])
        markup = {"inline_keyboard": rows} if rows else None
        text = "\n".join(lines)
        sent = False
        for link in self.data["links"]:
            b = link.get("bind") or {}
            mine = b.get("host") == host and b.get("session") == a["id"]
            if (link.get("muted") and not mine) or not self._wants(link, host, a):
                continue
            if kind == "done" and mine and tg.get("replies", True):
                continue   # 붙인 세션의 완료는 답이 곧 온다
            if batch:
                self.digest.setdefault(link["id"], []).append(
                    {"kind": kind, "host": host, "sid": a["id"], "project": project, "title": a.get("title") or a.get("name") or "",
                     "dur": dur, "ts": time.time()})
                continue
            chat = link["chat"]
            self.send(chat, text, after=lambda r, c=chat, h=host, sid=a["id"]: self._remember(c, r, h, sid),
                      **({"reply_markup": markup} if markup else {}))
            sent = True
        if sent:
            self._note("out", "bot", kind, a.get("title") or project, a["id"])

    # ---------- 알림 모으기(주기 요약) ----------
    def tick(self, now: float | None = None) -> None:
        """모아 둔 알림 가운데 주기가 찬 것을 요약 한 건으로 보낸다(수집기 소식이 올 때와 허브의 주기 작업이 부른다).

        주기는 첫 알림이 쌓인 때부터 센다. 방해 금지 시간에는 미뤘다가 끝나면 보낸다(그동안에도 보내기로 한 종류가 있으면 바로).
        모으기를 끄면(digestMin 0) 남은 것을 바로 보낸다."""
        if not self.digest:
            return
        now = time.time() if now is None else now
        tg = self.ops.config().get("telegram", {})
        period = tg.get("digestMin", 0) * 60
        keep = tg.get("quietKeep", ["approval"])
        for lid, evs in list(self.digest.items()):
            link = self.link_by_id(lid)
            if not link or link.get("muted") or not evs:
                del self.digest[lid]
                continue
            if now - evs[0]["ts"] < period or (self.quiet(tg, now) and not any(e["kind"] in keep for e in evs)):
                continue
            del self.digest[lid]
            waited = now - evs[0]["ts"]   # 제목의 기간: 보통은 주기 그대로, 방해 금지로 한참 미뤄졌으면 실제로 지난 시간
            self._send_digest(link, evs, period if period and waited < 2 * period else waited, tg)

    def _send_digest(self, link: dict, evs: list, span: float, tg: dict) -> None:
        s = self._s()
        still = {(x["host"], x["id"]) for x in self.ops.agents() if x.get("stalled")}
        rows: dict[tuple, dict] = {}   # 세션마다 한 줄: 완료한 턴 수·걸린 시간 합, 아직 막혀 있는지
        for e in evs:
            k = (e["host"], e["sid"])
            if e["kind"] == "stalled" and k not in still:
                continue   # 그사이 풀린 막힘은 알리지 않는다
            r = rows.setdefault(k, {"project": e["project"], "title": e["title"], "done": 0, "dur": 0.0, "stalled": False})
            r["title"] = e["title"] or r["title"]
            if e["kind"] == "done":
                r["done"] += 1
                r["dur"] += e["dur"]
            else:
                r["stalled"] = True
        if not rows:
            return
        done, stuck = sum(r["done"] for r in rows.values()), sum(r["stalled"] for r in rows.values())
        head = " · ".join([s["digest_head"].format(span=self._dur(span, s))] + ([s["digest_done"].format(n=done)] if done else [])
                          + ([s["digest_stalled"].format(n=stuck)] if stuck else []))
        lines = [head]
        order = sorted(rows.values(), key=lambda r: (not r["stalled"], r["project"].lower(), r["title"]))
        for r in order[:DIGEST_LINES]:
            parts = [("⏳ " if r["stalled"] else "✅ ") + r["project"]]
            if tg.get("detail", "basic") == "basic" and r["title"]:
                parts.append(r["title"][:40])
            if r["done"] > 1:
                parts.append(s["digest_turns"].format(n=r["done"]))
            if r["done"]:
                parts.append(self._dur(r["dur"], s))
            lines.append(" · ".join(parts))
        if len(order) > DIGEST_LINES:
            lines.append(s["digest_more"].format(n=len(order) - DIGEST_LINES))
        chat, only = link["chat"], next(iter(rows)) if len(rows) == 1 else None
        # 세션이 하나뿐인 요약은 답장으로 그 세션에 글을 보낼 수 있다
        self.send(chat, "\n".join(lines), after=(lambda r, c=chat: self._remember(c, r, *only)) if only else None)
        self._note("out", "bot", "digest", head[2:])

    def _remember(self, chat, res, host, sid) -> None:
        if isinstance(res, dict) and res.get("message_id"):
            self.reply_to[(chat, res["message_id"])] = (host, sid)
            if len(self.reply_to) > 300:
                for k in list(self.reply_to)[:150]:
                    del self.reply_to[k]

    # ---------- 붙인 세션의 답 ----------
    def relay(self, host: str, session: str, items: list) -> int:
        """수집기가 보낸 그 세션의 답을 붙인 채팅들로. 붙이기 전의 답·이미 보낸 답은 건너뛴다. 보낸 수."""
        if not self.enabled or not self.ops.config().get("telegram", {}).get("replies", True):
            return 0
        links = [x for x in self.data["links"] if (x.get("bind") or {}).get("host") == host and x["bind"].get("session") == session]
        if not links:
            return 0
        a = next((x for x in self.ops.agents() if x["host"] == host and x["id"] == session), None) or {}
        title = (a.get('title') or a.get('name') or a.get('project') or session[:8])[:60]
        head = f"💬 {title}\n"
        full = self.ops.config().get("telegram", {}).get("replyStyle", "line") == "full"
        n = 0
        for it in items:
            rid, text, ts = str(it.get("id", "")), str(it.get("text", "")), float(it.get("ts") or 0)
            if not rid or not text.strip() or rid in self.relayed:
                continue
            self.relayed.append(rid)
            for link in links:
                if ts and ts < link["bind"]["at"] - 5:
                    continue
                self.last_reply[link["chat"]] = (title, text)
                if not full:   # 한 줄: 층 · 세션 제목 · 첫 문장. 전체는 /more 로(자세한 것은 사무실 화면에서)
                    line = " · ".join(x for x in ("💬 " + (a.get("project") or ""), title[:40], first_line(text)) if x.strip(" ·💬"))
                    self.send(link["chat"], line[:300], after=lambda r, c=link["chat"]: self._remember(c, r, host, session))
                    n += 1
                    continue
                parts = split_text(text, REPLY_PART - len(head))   # HTML 로 바꾸면 길어지니 넉넉히 나눈다
                for i, part in enumerate(parts):
                    html = (f"💬 <b>{_esc(title)}</b>\n" if i == 0 else "") + md_to_html(part)
                    self.send(link["chat"], html, parse_mode="HTML", _plain=(head if i == 0 else "") + part,
                              after=lambda r, c=link["chat"]: self._remember(c, r, host, session))
                n += 1
            self._note("out", "bot", "reply", text, session)
        return n


class TgError(Exception):
    def __init__(self, code: int, desc: str, retry_after=None):
        super().__init__(f"{code} {desc}")
        self.code, self.desc, self.retry_after = code, desc, retry_after
