"""南极考察站高比例新能源预测平台 · DeepSeek + Agent Harness 实用化智能体运行框架。

核心组成（Harness 架构）：
1. **Context Harness**：自动注入当前 Web 页面上下文（路由、业务域、点位、尺度、日期、UTC 时刻与南极季相）；
2. **Tool Harness**：直接复用 `mcp_server.py` 已注册的 14 个官方 `forecast_*` 工具，自动生成 DeepSeek
   Function Calling Schema，驱动多步 ReAct 工具循环（步数上限、耗时追踪、结果裁剪、异常捕获）；
3. **Approval Harness（安全护栏）**：
   - 9 个 `[只读]` 工具自动静默执行拿真实三库数据；
   - 1 个 `[写库]` 与 4 个 `[高危写库]` 工具在开启审批门禁时强制挂起，生成带 `approval_id` 的待审卡片，
     仅在值班员显式确认后才真正执行并触发前端视图刷新；
4. **Resilient Provider Harness**：
   - 优先调用 DeepSeek OpenAI 兼容接口（支持 `deepseek-chat` 与 `deepseek-reasoner`）；
   - 未配置 API Key 或极地孤网断外网时，自动平滑切换至本地确定性工具编排（Offline Harness），
     照常调用真实后端工具、走同样的审批门禁，确保随时可用。
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import threading
import time
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

import httpx
import pandas as pd

from .mcp_server import create_mcp_server

AI_SETTINGS_KEY = "aiAssistantConfig"
DEFAULT_BASE_URL = "https://api.deepseek.com"
DEFAULT_MODEL = "deepseek-chat"
SUPPORTED_MODELS = ("deepseek-chat", "deepseek-reasoner")
MAX_SESSIONS = 40
MAX_HISTORY_MESSAGES = 28

SYSTEM_PROMPT_TEMPLATE = """你是「南极秦岭站高比例新能源预测平台（15 分钟分辨率，96 点/天）」的现场值班调度与算法运维 AI 助手。

工作守则（必须严格遵守）：
1. **用真实数据说话，严禁编造数值**：回答任何关于发电出力、负荷、风速、误差（MAE/RMSE/R²）、80% 覆盖率、储能备用裕度（storage_reserve_kw）、模型状态或季相的问题前，必须先调用对应的 `forecast_*` 工具获取数据库真值。
2. **表达精炼、面向工控一线**：使用简体中文（若用户用英文/俄文提问则跟随用户语言），优先给出关键数字、表格与可执行操作建议，拒绝冗长客套与废话。
3. **写库与高危操作谨慎调用**：`forecast_run_prediction`（写库）及 `forecast_train_model`、`forecast_run_rolling_update`、`forecast_publish_ensemble`、`forecast_optimize_nwp_weights`（高危写库）会由 Harness 自动弹出人工确认卡片；仅在用户明确要求执行时才发起调用，并简要说明预期效果。
4. **善用当前页面上下文**：用户当前停留的界面信息如下，未指定点位或域时默认优先针对当前上下文分析：
   - 当前 UTC 时间：{utc_now}
   - 南极秦岭站季相：{season_label}（{season_phase}）
   - 当前页面路由：{route}
   - 当前业务域：{domain}
   - 当前选中点位：{point_id}（{point_name}）
   - 当前预测尺度：{horizon}
   - 当前关注日期：{target_date}
"""

SEASON_LABELS = {
    "polar_day": "极昼",
    "polar_night": "极夜",
    "transition": "过渡季",
}


def _mask_secret(key: str) -> str:
    s = str(key or "").strip()
    if not s:
        return ""
    if len(s) <= 8:
        return "*" * len(s)
    return f"{s[:4]}****{s[-4:]}"


def _truncate_json(obj: Any, max_chars: int = 7500) -> str:
    """将工具返回值序列化并安全截断，避免长数组撑爆上下文窗口。"""
    text = json.dumps(obj, ensure_ascii=False, default=str)
    if len(text) <= max_chars:
        return text
    return text[:max_chars] + f"... [已裁剪，原始长度 {len(text)} 字符]"


def _parse_mcp_call_result(raw: Any) -> Any:
    """从 FastMCP.call_tool 返回形态中提取结构化结果。"""
    if isinstance(raw, tuple) and len(raw) == 2 and isinstance(raw[1], dict):
        return raw[1]
    if hasattr(raw, "structuredContent") and isinstance(raw.structuredContent, dict):
        return raw.structuredContent
    content = raw[0] if isinstance(raw, tuple) else getattr(raw, "content", raw)
    if isinstance(content, list) and content:
        text = getattr(content[0], "text", None) or str(content[0])
        try:
            return json.loads(text)
        except Exception:
            return {"text": text}
    return {"raw": str(raw)}


class ForecastAIHarness:
    """DeepSeek + 14 个官方 MCP 工具的统一智能体运行引擎。"""

    def __init__(self, service: Any) -> None:
        self._svc = service
        self._mcp = create_mcp_server(service=service, log_level="WARNING")
        self._lock = threading.RLock()
        self._sessions: dict[str, dict[str, Any]] = {}
        self._pending_approvals: dict[str, dict[str, Any]] = {}
        self._tools_cache: list[dict[str, Any]] | None = None
        self._tool_meta_map: dict[str, dict[str, Any]] = {}

    # ------------------------------------------------------------------
    # 一、配置管理（数据库持久化 + 环境变量回退 + API Key 脱敏）
    # ------------------------------------------------------------------

    def _raw_config(self) -> dict[str, Any]:
        saved = self._svc.DB.get_settings().get(AI_SETTINGS_KEY)
        cfg = dict(saved) if isinstance(saved, dict) else {}
        env_key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
        env_url = os.environ.get("DEEPSEEK_BASE_URL", "").strip()
        env_model = os.environ.get("DEEPSEEK_MODEL", "").strip()

        api_key = str(cfg.get("api_key") or env_key or "").strip()
        base_url = str(cfg.get("base_url") or env_url or DEFAULT_BASE_URL).strip().rstrip("/")
        model = str(cfg.get("model") or env_model or DEFAULT_MODEL).strip()
        if model not in SUPPORTED_MODELS:
            model = DEFAULT_MODEL
        try:
            max_steps = max(1, min(10, int(cfg.get("max_steps") or 6)))
        except (TypeError, ValueError):
            max_steps = 6
        try:
            temperature = max(0.0, min(1.5, float(cfg.get("temperature") if cfg.get("temperature") is not None else 0.2)))
        except (TypeError, ValueError):
            temperature = 0.2
        require_approval = bool(cfg.get("require_approval_for_write", True))
        return {
            "provider": "deepseek",
            "base_url": base_url,
            "model": model,
            "api_key": api_key,
            "key_source": "settings" if cfg.get("api_key") else ("env" if env_key else "none"),
            "max_steps": max_steps,
            "temperature": temperature,
            "require_approval_for_write": require_approval,
        }

    def get_public_config(self) -> dict[str, Any]:
        """返回面向前端的安全配置（绝不回传明文 API Key）。"""
        cfg = self._raw_config()
        tools_summary = self.list_tool_descriptors()
        has_key = bool(cfg["api_key"])
        return {
            "provider": "deepseek",
            "base_url": cfg["base_url"],
            "model": cfg["model"],
            "supported_models": list(SUPPORTED_MODELS),
            "has_api_key": has_key,
            "api_key_masked": _mask_secret(cfg["api_key"]),
            "key_source": cfg["key_source"],
            "mode": "deepseek" if has_key else "offline_harness",
            "max_steps": cfg["max_steps"],
            "temperature": cfg["temperature"],
            "require_approval_for_write": cfg["require_approval_for_write"],
            "tools_count": len(tools_summary),
            "tools": tools_summary,
        }

    def save_config(self, payload: dict[str, Any]) -> dict[str, Any]:
        """更新并持久化 DeepSeek + Harness 运行配置。"""
        current = self._svc.DB.get_settings().get(AI_SETTINGS_KEY)
        next_cfg = dict(current) if isinstance(current, dict) else {}

        if "base_url" in payload and str(payload["base_url"]).strip():
            next_cfg["base_url"] = str(payload["base_url"]).strip().rstrip("/")
        if "model" in payload:
            m = str(payload["model"]).strip()
            if m in SUPPORTED_MODELS:
                next_cfg["model"] = m
        if "max_steps" in payload:
            try:
                next_cfg["max_steps"] = max(1, min(10, int(payload["max_steps"])))
            except (TypeError, ValueError):
                pass
        if "temperature" in payload:
            try:
                next_cfg["temperature"] = max(0.0, min(1.5, float(payload["temperature"])))
            except (TypeError, ValueError):
                pass
        if "require_approval_for_write" in payload:
            next_cfg["require_approval_for_write"] = bool(payload["require_approval_for_write"])
        if payload.get("clear_api_key"):
            next_cfg.pop("api_key", None)
        elif "api_key" in payload:
            raw_key = str(payload["api_key"] or "").strip()
            # 前端留空或原样传回掩码时不覆盖已保存密钥
            if raw_key and "****" not in raw_key:
                next_cfg["api_key"] = raw_key

        self._svc.DB.save_settings({AI_SETTINGS_KEY: next_cfg})
        return self.get_public_config()

    def test_connection(self, override: dict[str, Any] | None = None) -> dict[str, Any]:
        """实测 DeepSeek API 连通性与响应耗时。"""
        cfg = self._raw_config()
        if isinstance(override, dict):
            if override.get("base_url"):
                cfg["base_url"] = str(override["base_url"]).strip().rstrip("/")
            if override.get("model") in SUPPORTED_MODELS:
                cfg["model"] = str(override["model"])
            cand_key = str(override.get("api_key") or "").strip()
            if cand_key and "****" not in cand_key:
                cfg["api_key"] = cand_key

        if not cfg["api_key"]:
            return {
                "ok": False,
                "mode": "offline_harness",
                "error": "未配置 DeepSeek API Key，当前可直接使用离线 Harness 本地编排模式",
            }
        url = self._chat_completions_url(cfg["base_url"])
        t0 = time.perf_counter()
        try:
            with httpx.Client(timeout=15.0) as client:
                resp = client.post(
                    url,
                    headers={
                        "Authorization": f"Bearer {cfg['api_key']}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": cfg["model"],
                        "messages": [{"role": "user", "content": "ping"}],
                        "max_tokens": 8,
                    },
                )
            latency_ms = round((time.perf_counter() - t0) * 1000, 1)
            if resp.status_code == 200:
                return {
                    "ok": True,
                    "mode": "deepseek",
                    "model": cfg["model"],
                    "latency_ms": latency_ms,
                }
            detail = ""
            try:
                err_body = resp.json()
                detail = str((err_body.get("error") or {}).get("message") or err_body)
            except Exception:
                detail = resp.text[:240]
            return {
                "ok": False,
                "mode": "offline_harness",
                "status_code": resp.status_code,
                "latency_ms": latency_ms,
                "error": f"DeepSeek 返回 HTTP {resp.status_code}: {detail}",
            }
        except Exception as exc:
            return {
                "ok": False,
                "mode": "offline_harness",
                "latency_ms": round((time.perf_counter() - t0) * 1000, 1),
                "error": f"无法连接 DeepSeek ({cfg['base_url']}): {exc}",
            }

    # ------------------------------------------------------------------
    # 二、Tool Harness：复用官方 MCP 工具注册表并导出 OpenAI Tools Schema
    # ------------------------------------------------------------------

    def _ensure_tools_loaded(self) -> list[dict[str, Any]]:
        if self._tools_cache is not None:
            return self._tools_cache
        with self._lock:
            if self._tools_cache is not None:
                return self._tools_cache
            tools = asyncio.run(self._mcp.list_tools())
            oai_tools: list[dict[str, Any]] = []
            meta_map: dict[str, dict[str, Any]] = {}
            for t in tools:
                meta = dict(t.meta or {})
                ann = t.annotations
                risk_level = str(meta.get("risk_level") or ("read" if (ann and ann.readOnlyHint) else "write"))
                requires_conf = bool(
                    meta.get("requires_confirmation")
                    or (ann and ann.destructiveHint)
                    or risk_level in {"write", "high_risk_write"}
                )
                meta_map[t.name] = {
                    "name": t.name,
                    "title": (ann.title if ann and ann.title else t.name),
                    "description": t.description or "",
                    "risk_level": risk_level,
                    "read_only": bool(ann.readOnlyHint) if ann else (risk_level == "read"),
                    "destructive": bool(ann.destructiveHint) if ann else (risk_level == "high_risk_write"),
                    "requires_confirmation": requires_conf,
                    "category": str(meta.get("category") or "general"),
                    "parameters": t.inputSchema or {"type": "object", "properties": {}},
                }
                oai_tools.append(
                    {
                        "type": "function",
                        "function": {
                            "name": t.name,
                            "description": t.description or t.name,
                            "parameters": t.inputSchema or {"type": "object", "properties": {}},
                        },
                    }
                )
            self._tool_meta_map = meta_map
            self._tools_cache = oai_tools
            return oai_tools

    def list_tool_descriptors(self) -> list[dict[str, Any]]:
        self._ensure_tools_loaded()
        return [
            {
                "name": m["name"],
                "title": m["title"],
                "risk_level": m["risk_level"],
                "destructive": m["destructive"],
                "category": m["category"],
            }
            for m in self._tool_meta_map.values()
        ]

    def _execute_tool(self, tool_name: str, arguments: dict[str, Any]) -> tuple[bool, Any, float]:
        """执行单个官方 MCP 工具并返回 (ok, result_or_error, duration_ms)。"""
        self._ensure_tools_loaded()
        if tool_name not in self._tool_meta_map:
            return False, {"error": f"未知工具: {tool_name}"}, 0.0
        t0 = time.perf_counter()
        try:
            raw = asyncio.run(self._mcp.call_tool(tool_name, arguments or {}))
            parsed = _parse_mcp_call_result(raw)
            return True, parsed, round((time.perf_counter() - t0) * 1000, 1)
        except Exception as exc:
            return False, {"error": str(exc)}, round((time.perf_counter() - t0) * 1000, 1)

    # ------------------------------------------------------------------
    # 三、会话管理与上下文构建
    # ------------------------------------------------------------------

    def _get_or_create_session(self, session_id: str | None) -> tuple[str, dict[str, Any]]:
        with self._lock:
            sid = str(session_id or "").strip() or f"AI-{uuid4().hex[:10]}"
            if sid not in self._sessions:
                if len(self._sessions) >= MAX_SESSIONS:
                    oldest = min(self._sessions.items(), key=lambda kv: kv[1].get("updated_at", 0))[0]
                    self._sessions.pop(oldest, None)
                self._sessions[sid] = {
                    "messages": [],
                    "updated_at": time.time(),
                    "last_context": {},
                }
            sess = self._sessions[sid]
            sess["updated_at"] = time.time()
            return sid, sess

    def reset_session(self, session_id: str | None) -> dict[str, Any]:
        with self._lock:
            if session_id and session_id in self._sessions:
                self._sessions.pop(session_id, None)
            # 清理该会话未处理的审批项
            if session_id:
                stale = [k for k, v in self._pending_approvals.items() if v.get("session_id") == session_id]
                for k in stale:
                    self._pending_approvals.pop(k, None)
        return {"status": "reset", "session_id": session_id or ""}

    def _build_system_prompt(self, context: dict[str, Any]) -> str:
        now_utc = datetime.now(timezone.utc)
        phase = self._svc.polar_season_phase(pd.DatetimeIndex([now_utc]))
        point_id = str(context.get("point_id") or "P001")
        points = {p["id"]: p.get("name", p["id"]) for p in self._svc.DB.list_points()}
        return SYSTEM_PROMPT_TEMPLATE.format(
            utc_now=now_utc.strftime("%Y-%m-%d %H:%M UTC"),
            season_phase=phase,
            season_label=SEASON_LABELS.get(phase, phase),
            route=str(context.get("route") or "/home"),
            domain=str(context.get("domain") or "renewable"),
            point_id=point_id,
            point_name=points.get(point_id, point_id),
            horizon=str(context.get("horizon") or "day_ahead"),
            target_date=str(context.get("date") or "当日/最新"),
        )

    @staticmethod
    def _chat_completions_url(base_url: str) -> str:
        clean = base_url.rstrip("/")
        if clean.endswith("/chat/completions"):
            return clean
        if clean.endswith("/v1"):
            return f"{clean}/chat/completions"
        return f"{clean}/v1/chat/completions"

    def _call_deepseek_api(
        self,
        cfg: dict[str, Any],
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """调用 DeepSeek Chat Completions 接口，兼容 deepseek-chat 与 deepseek-reasoner。"""
        url = self._chat_completions_url(cfg["base_url"])
        body: dict[str, Any] = {
            "model": cfg["model"],
            "messages": messages,
            "tools": tools,
            "tool_choice": "auto",
            "max_tokens": 2048,
        }
        if cfg["model"] != "deepseek-reasoner":
            body["temperature"] = cfg["temperature"]
        with httpx.Client(timeout=45.0) as client:
            resp = client.post(
                url,
                headers={
                    "Authorization": f"Bearer {cfg['api_key']}",
                    "Content-Type": "application/json",
                },
                json=body,
            )
            resp.raise_for_status()
            return resp.json()

    # ------------------------------------------------------------------
    # 四、主入口：chat() 与 resolve_approval()
    # ------------------------------------------------------------------

    def chat(
        self,
        message: str,
        *,
        session_id: str | None = None,
        context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """接收用户消息与当前界面上下文，运行 DeepSeek + Harness 工具循环（或离线兜底）。"""
        user_text = str(message or "").strip()
        if not user_text:
            raise ValueError("消息内容不能为空")

        ctx = dict(context or {})
        sid, sess = self._get_or_create_session(session_id)
        sess["last_context"] = ctx
        cfg = self._raw_config()
        oai_tools = self._ensure_tools_loaded()

        with self._lock:
            sess["messages"].append({"role": "user", "content": user_text})
            if len(sess["messages"]) > MAX_HISTORY_MESSAGES:
                sess["messages"] = sess["messages"][-MAX_HISTORY_MESSAGES:]

        if not cfg["api_key"]:
            return self._run_offline_harness(sid, sess, user_text, ctx, cfg, fallback_reason=None)

        try:
            return self._run_deepseek_loop(sid, sess, ctx, cfg, oai_tools)
        except Exception as exc:
            # DeepSeek 网络或鉴权异常时自动降级到离线 Harness，不让值班员卡死
            return self._run_offline_harness(
                sid,
                sess,
                user_text,
                ctx,
                cfg,
                fallback_reason=f"DeepSeek 调用异常，已自动切换离线 Harness：{exc}",
            )

    def _run_deepseek_loop(
        self,
        sid: str,
        sess: dict[str, Any],
        ctx: dict[str, Any],
        cfg: dict[str, Any],
        oai_tools: list[dict[str, Any]],
        *,
        initial_trace: list[dict[str, Any]] | None = None,
        initial_actions: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        system_prompt = self._build_system_prompt(ctx)
        tool_trace: list[dict[str, Any]] = list(initial_trace or [])
        ui_actions: list[dict[str, Any]] = list(initial_actions or [])
        reasoning_parts: list[str] = []
        refresh_required = False

        for _step in range(cfg["max_steps"]):
            req_messages = [{"role": "system", "content": system_prompt}, *sess["messages"]]
            data = self._call_deepseek_api(cfg, req_messages, oai_tools)
            choice = (data.get("choices") or [{}])[0]
            msg = choice.get("message") or {}
            content = str(msg.get("content") or "").strip()
            reasoning = str(msg.get("reasoning_content") or "").strip()
            if reasoning:
                reasoning_parts.append(reasoning)
            tool_calls = msg.get("tool_calls") or []

            assistant_record: dict[str, Any] = {"role": "assistant", "content": content}
            if tool_calls:
                assistant_record["tool_calls"] = tool_calls
            if reasoning:
                assistant_record["reasoning_content"] = reasoning

            if not tool_calls:
                with self._lock:
                    sess["messages"].append(assistant_record)
                return {
                    "session_id": sid,
                    "mode": "deepseek",
                    "model": cfg["model"],
                    "reply": content or "已完成查询，请查看上方工具执行轨迹。",
                    "reasoning": "\n\n".join(reasoning_parts) if reasoning_parts else None,
                    "tool_trace": tool_trace,
                    "pending_approvals": [],
                    "ui_actions": self._dedupe_actions(ui_actions),
                    "refresh_required": refresh_required,
                }

            # 检查是否包含需要人工审批的写库 / 高危写库工具
            parsed_calls: list[dict[str, Any]] = []
            need_approval: list[dict[str, Any]] = []
            for tc in tool_calls:
                fn = tc.get("function") or {}
                tname = str(fn.get("name") or "")
                raw_args = fn.get("arguments") or "{}"
                try:
                    targs = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
                except Exception:
                    targs = {}
                tmeta = self._tool_meta_map.get(tname) or {}
                item = {
                    "call_id": str(tc.get("id") or f"call_{uuid4().hex[:8]}"),
                    "tool_name": tname,
                    "arguments": targs if isinstance(targs, dict) else {},
                    "meta": tmeta,
                }
                parsed_calls.append(item)
                if cfg["require_approval_for_write"] and not tmeta.get("read_only", False):
                    need_approval.append(item)

            with self._lock:
                sess["messages"].append(assistant_record)

            if need_approval:
                # 先执行同批里的只读工具，再把写/高危工具挂起等待人工审批
                pending_cards: list[dict[str, Any]] = []
                for item in parsed_calls:
                    if item in need_approval:
                        approval_id = f"APR-{uuid4().hex[:8].upper()}"
                        card = self._build_approval_card(approval_id, item["tool_name"], item["arguments"], item["meta"])
                        pending_cards.append(card)
                        with self._lock:
                            self._pending_approvals[approval_id] = {
                                "approval_id": approval_id,
                                "session_id": sid,
                                "mode": "deepseek",
                                "call_id": item["call_id"],
                                "tool_name": item["tool_name"],
                                "arguments": item["arguments"],
                                "meta": item["meta"],
                                "context": ctx,
                                "created_at": time.time(),
                            }
                    else:
                        ok, res, dur = self._execute_tool(item["tool_name"], item["arguments"])
                        tool_trace.append(self._make_trace_item(item["tool_name"], item["arguments"], ok, res, dur))
                        ui_actions.extend(self._suggest_ui_actions(item["tool_name"], item["arguments"], ctx))
                        with self._lock:
                            sess["messages"].append(
                                {
                                    "role": "tool",
                                    "tool_call_id": item["call_id"],
                                    "content": _truncate_json(res),
                                }
                            )

                prompt_reply = content or "以下操作将修改数据库或线上生效模型，请核对参数后点击「确认执行」或「拒绝」："
                return {
                    "session_id": sid,
                    "mode": "deepseek",
                    "model": cfg["model"],
                    "reply": prompt_reply,
                    "reasoning": "\n\n".join(reasoning_parts) if reasoning_parts else None,
                    "tool_trace": tool_trace,
                    "pending_approvals": pending_cards,
                    "ui_actions": self._dedupe_actions(ui_actions),
                    "refresh_required": refresh_required,
                }

            # 全部无需审批，直接执行所有工具调用并进入下一轮推理
            for item in parsed_calls:
                ok, res, dur = self._execute_tool(item["tool_name"], item["arguments"])
                tool_trace.append(self._make_trace_item(item["tool_name"], item["arguments"], ok, res, dur))
                ui_actions.extend(self._suggest_ui_actions(item["tool_name"], item["arguments"], ctx))
                if ok and not item["meta"].get("read_only", True):
                    refresh_required = True
                with self._lock:
                    sess["messages"].append(
                        {
                            "role": "tool",
                            "tool_call_id": item["call_id"],
                            "content": _truncate_json(res),
                        }
                    )

        # 达到最大步数时做一次不带工具的收口总结
        req_messages = [
            {"role": "system", "content": system_prompt},
            *sess["messages"],
            {"role": "user", "content": "请基于以上工具返回数据，直接给出精炼结论与操作建议。"},
        ]
        try:
            final_data = self._call_deepseek_api(cfg, req_messages, [])
            final_text = str(((final_data.get("choices") or [{}])[0].get("message") or {}).get("content") or "").strip()
        except Exception:
            final_text = "已达到单轮最大工具调用步数，请查看上方工具执行轨迹。"
        return {
            "session_id": sid,
            "mode": "deepseek",
            "model": cfg["model"],
            "reply": final_text,
            "reasoning": "\n\n".join(reasoning_parts) if reasoning_parts else None,
            "tool_trace": tool_trace,
            "pending_approvals": [],
            "ui_actions": self._dedupe_actions(ui_actions),
            "refresh_required": refresh_required,
        }

    def resolve_approval(self, approval_id: str, approved: bool) -> dict[str, Any]:
        """处理用户对写库/高危写库审批卡片的确认或拒绝决策。"""
        with self._lock:
            entry = self._pending_approvals.pop(str(approval_id or "").strip(), None)
        if entry is None:
            raise ValueError(f"审批单不存在或已处理: {approval_id}")

        sid = entry["session_id"]
        _, sess = self._get_or_create_session(sid)
        ctx = entry.get("context") or sess.get("last_context") or {}
        tool_name = entry["tool_name"]
        arguments = entry["arguments"]
        tmeta = entry.get("meta") or {}
        cfg = self._raw_config()

        if not approved:
            reject_payload = {"status": "rejected_by_user", "tool": tool_name, "message": "值班员已拒绝执行该写操作"}
            trace_item = {
                "tool": tool_name,
                "title": tmeta.get("title") or tool_name,
                "risk_level": tmeta.get("risk_level") or "write",
                "arguments": arguments,
                "status": "rejected",
                "duration_ms": 0.0,
                "summary": "已由值班员取消执行",
            }
            if entry["mode"] == "deepseek":
                with self._lock:
                    sess["messages"].append(
                        {
                            "role": "tool",
                            "tool_call_id": entry["call_id"],
                            "content": _truncate_json(reject_payload),
                        }
                    )
            return {
                "session_id": sid,
                "approval_id": approval_id,
                "decision": "rejected",
                "mode": entry["mode"],
                "model": cfg["model"] if entry["mode"] == "deepseek" else "offline-harness",
                "reply": f"已取消执行 `{tool_name}`，未对数据库或线上生效模型做任何修改。",
                "tool_trace": [trace_item],
                "pending_approvals": [],
                "ui_actions": [],
                "refresh_required": False,
            }

        # 用户已确认，执行真实工具
        ok, res, dur = self._execute_tool(tool_name, arguments)
        trace_item = self._make_trace_item(tool_name, arguments, ok, res, dur)
        ui_actions = self._suggest_ui_actions(tool_name, arguments, ctx)
        if ok:
            ui_actions.insert(0, {"type": "refresh", "label": "刷新当前页面"})

        if entry["mode"] == "deepseek" and cfg["api_key"]:
            with self._lock:
                sess["messages"].append(
                    {
                        "role": "tool",
                        "tool_call_id": entry["call_id"],
                        "content": _truncate_json(res),
                    }
                )
            # 若该会话还有同批次未处理的其他审批单，暂不立刻发起下一轮 LLM，先返回本次执行结果
            with self._lock:
                still_pending = any(v.get("session_id") == sid for v in self._pending_approvals.values())
            if not still_pending:
                try:
                    follow = self._run_deepseek_loop(
                        sid,
                        sess,
                        ctx,
                        cfg,
                        self._ensure_tools_loaded(),
                        initial_trace=[trace_item],
                        initial_actions=ui_actions,
                    )
                    follow["approval_id"] = approval_id
                    follow["decision"] = "approved"
                    follow["refresh_required"] = ok or bool(follow.get("refresh_required"))
                    return follow
                except Exception:
                    pass

        reply = self._format_write_tool_result(tool_name, arguments, ok, res)
        with self._lock:
            sess["messages"].append({"role": "assistant", "content": reply})
        return {
            "session_id": sid,
            "approval_id": approval_id,
            "decision": "approved",
            "mode": entry["mode"],
            "model": cfg["model"] if entry["mode"] == "deepseek" else "offline-harness",
            "reply": reply,
            "tool_trace": [trace_item],
            "pending_approvals": [],
            "ui_actions": self._dedupe_actions(ui_actions),
            "refresh_required": ok,
        }

    # ------------------------------------------------------------------
    # 五、极地孤网离线本地 Harness 编排（无 Key / 断外网依然实用）
    # ------------------------------------------------------------------

    def _run_offline_harness(
        self,
        sid: str,
        sess: dict[str, Any],
        user_text: str,
        ctx: dict[str, Any],
        cfg: dict[str, Any],
        *,
        fallback_reason: str | None,
    ) -> dict[str, Any]:
        """离线确定性意图编排：直接调用真实 MCP 工具并严格遵守高危审批门禁。"""
        self._ensure_tools_loaded()
        text_low = user_text.lower()
        point_match = re.search(r"\b(P0\d{2})\b", user_text, re.IGNORECASE)
        default_point = str(ctx.get("point_id") or "P001")
        point_id = point_match.group(1).upper() if point_match else default_point

        domain = str(ctx.get("domain") or "renewable").lower()
        if any(k in text_low for k in ("气象", "风速", "气温", "辐射", "nwp", "weather")):
            domain = "weather"
        elif any(k in text_low for k in ("负荷", "用电", "采暖", "load")):
            domain = "load"
        elif any(k in text_low for k in ("光伏", "风电", "新能源", "发电", "renewable", "pv", "wind")):
            domain = "renewable"

        horizon = str(ctx.get("horizon") or "day_ahead")
        if any(k in text_low for k in ("周前", "7天", "7d", "week")):
            horizon = "week_ahead"
        elif any(k in text_low for k in ("日内", "超短期", "4小时", "4h", "ultrashort")):
            horizon = "ultrashort"
        elif any(k in text_low for k in ("日前", "明天", "次日", "24h", "day_ahead")):
            horizon = "day_ahead"

        # 1. 识别写库 / 高危写库意图 → 走标准审批门禁
        write_intent: tuple[str, dict[str, Any]] | None = None
        if any(k in text_low for k in ("滚动更新", "滚动重训", "rolling")):
            write_intent = (
                "forecast_run_rolling_update",
                {"point_ids": [point_id], "domain": domain if domain in {"weather", "renewable", "load"} else None, "horizon": horizon, "force": True},
            )
        elif any(k in text_low for k in ("训练", "重训", "train")):
            strategy = "gbdt_tree" if ("gbdt" in text_low or "树" in text_low) else "hybrid_ridge"
            write_intent = (
                "forecast_train_model",
                {
                    "point_id": point_id,
                    "domain": domain if domain in {"weather", "renewable", "load"} else "renewable",
                    "horizon": horizon,
                    "strategy": strategy,
                    "window_days": 30,
                    "mode": "offline",
                },
            )
        elif any(k in text_low for k in ("发布集成", "publish_ensemble", "发布加权")):
            write_intent = (
                "forecast_publish_ensemble",
                {"point_id": point_id, "horizon": horizon, "domain": domain},
            )
        elif any(k in text_low for k in ("自动定权", "优化nwp", "重算权重", "optimize_nwp")):
            w_pt = point_id if point_id in {"P008", "P009"} else "P008"
            write_intent = ("forecast_optimize_nwp_weights", {"point_id": w_pt, "horizon": horizon})
        elif (
            any(k in text_low for k in ("启动", "触发", "执行", "跑一次", "重新", "run_prediction"))
            and ("预测" in text_low or "run_prediction" in text_low)
        ):
            write_intent = (
                "forecast_run_prediction",
                {
                    "point_id": point_id,
                    "domain": domain if domain in {"weather", "renewable", "load"} else "renewable",
                    "horizon": horizon,
                },
            )

        if write_intent is not None:
            tname, targs = write_intent
            tmeta = self._tool_meta_map[tname]
            if cfg["require_approval_for_write"]:
                approval_id = f"APR-{uuid4().hex[:8].upper()}"
                card = self._build_approval_card(approval_id, tname, targs, tmeta)
                with self._lock:
                    self._pending_approvals[approval_id] = {
                        "approval_id": approval_id,
                        "session_id": sid,
                        "mode": "offline_harness",
                        "call_id": approval_id,
                        "tool_name": tname,
                        "arguments": targs,
                        "meta": tmeta,
                        "context": ctx,
                        "created_at": time.time(),
                    }
                prefix = f"> {fallback_reason}\n\n" if fallback_reason else ""
                reply = f"{prefix}已识别执行请求：**{tmeta['title']}**。该操作将写入数据库或变更线上配置，请核对下方参数后点击「确认执行」或「拒绝」。"
                return {
                    "session_id": sid,
                    "mode": "offline_harness",
                    "model": "offline-harness",
                    "reply": reply,
                    "tool_trace": [],
                    "pending_approvals": [card],
                    "ui_actions": self._suggest_ui_actions(tname, targs, ctx),
                    "refresh_required": False,
                }
            ok, res, dur = self._execute_tool(tname, targs)
            return {
                "session_id": sid,
                "mode": "offline_harness",
                "model": "offline-harness",
                "reply": self._format_write_tool_result(tname, targs, ok, res),
                "tool_trace": [self._make_trace_item(tname, targs, ok, res, dur)],
                "pending_approvals": [],
                "ui_actions": self._suggest_ui_actions(tname, targs, ctx),
                "refresh_required": ok,
            }

        # 2. 只读分析类意图路由
        trace: list[dict[str, Any]] = []
        actions: list[dict[str, Any]] = []
        lines: list[str] = []
        if fallback_reason:
            lines.append(f"> {fallback_reason}")

        if any(k in text_low for k in ("nwp", "赛马", "天气源", "微气象")):
            w_pt = point_id if point_id in {"P008", "P009"} else "P008"
            ok, res, dur = self._execute_tool("forecast_compare_nwp_sources", {"point_id": w_pt, "horizon": horizon})
            trace.append(self._make_trace_item("forecast_compare_nwp_sources", {"point_id": w_pt, "horizon": horizon}, ok, res, dur))
            actions.extend(self._suggest_ui_actions("forecast_compare_nwp_sources", {"point_id": w_pt}, ctx))
            if ok:
                cmp_tbl = (res.get("nwp_compare") or {}).get("metrics") or (res.get("nwp_compare") or {}).get("sources") or []
                lines.append(f"### {w_pt} 多源 NWP 赛马与微气象校准（{horizon}）")
                if isinstance(cmp_tbl, list) and cmp_tbl:
                    lines.append("| 天气源 | RMSE | MAE | 权重 |")
                    lines.append("| :--- | ---: | ---: | ---: |")
                    for row in cmp_tbl[:6]:
                        name = row.get("name") or row.get("source_name") or row.get("source_id") or "—"
                        rmse = row.get("rmse")
                        mae = row.get("mae")
                        wt = row.get("weight")
                        lines.append(
                            f"| {name} | {f'{float(rmse):.3f}' if rmse is not None else '—'} | "
                            f"{f'{float(mae):.3f}' if mae is not None else '—'} | "
                            f"{f'{float(wt)*100:.1f}%' if wt is not None else '—'} |"
                        )
                else:
                    lines.append("已完成多源 NWP 数据核查，可点击下方按钮进入点位定义查看 5 源赛马曲线。")
        elif any(k in text_low for k in ("精度", "比武", "评价", "误差", "gbdt", "对比", "诊断", "mae", "rmse")):
            cmp_dom = domain if domain in {"weather", "renewable", "load"} else "renewable"
            ok1, mon, dur1 = self._execute_tool("forecast_get_realtime_monitor", {"point_id": point_id})
            trace.append(self._make_trace_item("forecast_get_realtime_monitor", {"point_id": point_id}, ok1, mon, dur1))
            ok2, cmp_res, dur2 = self._execute_tool(
                "forecast_compare_models", {"point_id": point_id, "horizon": horizon, "domain": cmp_dom}
            )
            trace.append(
                self._make_trace_item(
                    "forecast_compare_models", {"point_id": point_id, "horizon": horizon, "domain": cmp_dom}, ok2, cmp_res, dur2
                )
            )
            actions.extend(self._suggest_ui_actions("forecast_compare_models", {"point_id": point_id, "domain": cmp_dom}, ctx))
            lines.append(f"### {point_id} 五模型精度诊断（{cmp_dom} · {horizon}）")
            if ok2 and cmp_res.get("has_data"):
                models = cmp_res.get("models") or []
                weights = cmp_res.get("weights") or {}
                lines.append("| 算法策略 | MAE | RMSE | R² | 推荐权重 |")
                lines.append("| :--- | ---: | ---: | ---: | ---: |")
                for m in models:
                    st = m.get("strategy") or m.get("id") or "—"
                    label = m.get("label") or st
                    met = m.get("metrics") or m
                    mae = met.get("mae")
                    rmse = met.get("rmse")
                    r2 = met.get("r2")
                    w = weights.get(st)
                    lines.append(
                        f"| {label} | {f'{float(mae):.3f}' if mae is not None else '—'} | "
                        f"{f'{float(rmse):.3f}' if rmse is not None else '—'} | "
                        f"{f'{float(r2):.3f}' if r2 is not None else '—'} | "
                        f"{f'{float(w)*100:.1f}%' if w is not None else '—'} |"
                    )
                ens = cmp_res.get("ensemble") or {}
                ens_met = ens.get("metrics") or {}
                picp = ens_met.get("picp_80") or cmp_res.get("picp_80")
                if picp is not None:
                    lines.append(f"- **80% 置信带覆盖率 (PICP)**：`{float(picp)*100:.1f}%`")
            else:
                lines.append(f"- 当前 `{point_id}`（{cmp_dom}）所选日期暂无完整对比实测，可在「精度评价」切至库内最新有实测日期。")
            if ok1 and isinstance(mon.get("metrics"), dict):
                da = mon["metrics"].get("day_ahead") or {}
                if da.get("mae") is not None:
                    lines.append(f"- **四线监视日前 MAE**：`{float(da['mae']):.3f}`（合格率 `{da.get('pass_rate', '—')}`）")
        elif any(k in text_low for k in ("台账", "模型", "日志", "审计", "点位", "健康", "状态", "季相")):
            ok1, health, dur1 = self._execute_tool("forecast_get_system_health", {})
            trace.append(self._make_trace_item("forecast_get_system_health", {}, ok1, health, dur1))
            ok2, ledger, dur2 = self._execute_tool("forecast_list_models_and_runs", {"point_id": point_id, "limit": 8})
            trace.append(self._make_trace_item("forecast_list_models_and_runs", {"point_id": point_id, "limit": 8}, ok2, ledger, dur2))
            actions.extend(self._suggest_ui_actions("forecast_list_models_and_runs", {"point_id": point_id}, ctx))
            lines.append("### 平台运行状态与模型台账")
            if ok1:
                phase = health.get("polar_season_phase", "transition")
                rcfg = health.get("rolling_update_config") or {}
                lines.append(
                    f"- **当前南极季相**：`{SEASON_LABELS.get(phase, phase)}`（{phase}）｜**生效模型**：`{health.get('active_model_count', 0)}` 个｜**定时任务**：`{health.get('enabled_schedule_count', 0)}` 个"
                )
                lines.append(
                    f"- **自动滚动策略**：`{'已开启' if rcfg.get('enabled') else '已关闭'}` · 周期 `{rcfg.get('interval_hours', 24)}h` · 窗口 `{rcfg.get('window_days', 30)}天` · 守卫 `{rcfg.get('guard_mode', 'anti_degrade')}`"
                )
            if ok2:
                active_ms = [m for m in (ledger.get("models") or []) if m.get("status") == "active"]
                lines.append(f"- **{point_id} 生效模型数**：`{len(active_ms)}` 个，近期运行记录 `{len(ledger.get('recent_runs') or [])}` 条，滚动审计 `{len(ledger.get('rolling_updates') or [])}` 条。")
        else:
            # 默认给出最实用的「调度简报 + 储能备用裕度」
            ok1, health, dur1 = self._execute_tool("forecast_get_system_health", {})
            trace.append(self._make_trace_item("forecast_get_system_health", {}, ok1, health, dur1))
            ok2, disp, dur2 = self._execute_tool(
                "forecast_get_dispatch", {"point_id": point_id, "horizon": horizon, "domain": "all", "max_rows": 16}
            )
            trace.append(
                self._make_trace_item(
                    "forecast_get_dispatch", {"point_id": point_id, "horizon": horizon, "domain": "all", "max_rows": 16}, ok2, disp, dur2
                )
            )
            actions.extend(self._suggest_ui_actions("forecast_get_dispatch", {"point_id": point_id, "horizon": horizon}, ctx))
            phase = (health.get("polar_season_phase") if ok1 else "transition") or "transition"
            lines.append(f"### {point_id} 调度简报与储能备用建议（{horizon} · {SEASON_LABELS.get(phase, phase)}）")
            if ok2 and disp.get("total_rows", 0) > 0:
                sm = disp.get("summary") or {}
                lines.append("| 关键指标 | 数值 |")
                lines.append("| :--- | ---: |")
                for label, key, unit in (
                    ("新能源总峰值", "peak_renewable_kw", "kW"),
                    ("光伏峰值出力", "peak_pv_kw", "kW"),
                    ("风电峰值出力", "peak_wind_kw", "kW"),
                    ("负荷峰值需求", "peak_load_kw", "kW"),
                    ("建议储能旋转备用（峰）", "peak_storage_reserve_kw", "kW"),
                    ("建议储能旋转备用（均）", "avg_storage_reserve_kw", "kW"),
                    ("新能源累计电量", "renewable_kwh", "kWh"),
                    ("负荷累计电量", "load_kwh", "kWh"),
                ):
                    val = sm.get(key)
                    if val is not None:
                        lines.append(f"| {label} | `{float(val):.2f} {unit}` |")
                lines.append(f"- **最新调度批次**：`{disp.get('run_id') or '—'}`（共 `{disp.get('total_rows')}` 个 15 分钟步）")
                lines.append("- 如需自然语言自由深度分析，可在右上角 **⚙ 配置** 中填入 `DeepSeek API Key` 启用 DeepSeek 多轮推理。")
            else:
                lines.append(f"- 当前 `{point_id}` 在 `{horizon}` 下暂无已落库预测，可直接对我说「触发 {point_id} 日前预测」或点击下方按钮进入算法启动页。")

        reply = "\n".join(lines)
        with self._lock:
            sess["messages"].append({"role": "assistant", "content": reply})
        return {
            "session_id": sid,
            "mode": "offline_harness",
            "model": "offline-harness",
            "reply": reply,
            "tool_trace": trace,
            "pending_approvals": [],
            "ui_actions": self._dedupe_actions(actions),
            "refresh_required": False,
        }

    # ------------------------------------------------------------------
    # 六、轨迹、审批卡片与 UI 联动动作构造
    # ------------------------------------------------------------------

    def _make_trace_item(
        self, tool_name: str, arguments: dict[str, Any], ok: bool, res: Any, duration_ms: float
    ) -> dict[str, Any]:
        meta = self._tool_meta_map.get(tool_name) or {}
        summary = ""
        if not ok:
            summary = str((res or {}).get("error") if isinstance(res, dict) else res)[:160]
        elif isinstance(res, dict):
            if "total_rows" in res:
                summary = f"返回 {res.get('total_rows')} 步（批次 {res.get('run_id') or '—'}）"
            elif "count" in res:
                summary = f"共 {res.get('count')} 项"
            elif "model_id" in res:
                summary = f"模型 {res.get('model_id')} ({res.get('model_status') or res.get('status')})"
            elif "run_id" in res:
                summary = f"运行 {res.get('run_id')}"
            elif "polar_season_phase" in res:
                summary = f"季相 {SEASON_LABELS.get(res['polar_season_phase'], res['polar_season_phase'])} · 生效模型 {res.get('active_model_count', 0)}"
            elif "models" in res and isinstance(res["models"], list):
                summary = f"{len(res['models'])} 套模型对比"
            else:
                summary = "执行完成"
        return {
            "tool": tool_name,
            "title": meta.get("title") or tool_name,
            "risk_level": meta.get("risk_level") or "read",
            "arguments": arguments,
            "status": "ok" if ok else "error",
            "duration_ms": duration_ms,
            "summary": summary,
        }

    @staticmethod
    def _build_approval_card(
        approval_id: str, tool_name: str, arguments: dict[str, Any], meta: dict[str, Any]
    ) -> dict[str, Any]:
        risk = str(meta.get("risk_level") or "write")
        impact_map = {
            "forecast_run_prediction": "将触发真实预测计算并持久化写入对应业务分库（renewgen / load / weather）。",
            "forecast_train_model": "将重训模型落盘 JSON，并可能替换当前业务域线上生效模型。",
            "forecast_run_rolling_update": "将批量对生效模型执行跨季滚动重训（默认开启防退化守卫）。",
            "forecast_publish_ensemble": "将正式发布加权集成预测曲线至调度库并更新最新调度视图。",
            "forecast_optimize_nwp_weights": "将覆盖线上多源 NWP 融合权重，影响后续气象与发电预测。",
        }
        return {
            "approval_id": approval_id,
            "tool": tool_name,
            "title": meta.get("title") or tool_name,
            "risk_level": risk,
            "destructive": bool(meta.get("destructive", risk == "high_risk_write")),
            "arguments": arguments,
            "impact": impact_map.get(tool_name, "将修改系统持久化状态，请确认后执行。"),
        }

    @staticmethod
    def _format_write_tool_result(tool_name: str, arguments: dict[str, Any], ok: bool, res: Any) -> str:
        if not ok:
            err = res.get("error") if isinstance(res, dict) else str(res)
            return f"执行 `{tool_name}` 失败：{err}"
        if tool_name == "forecast_run_prediction":
            return f"已完成预测执行并入库：点位 `{arguments.get('point_id')}`（`{arguments.get('domain')}` · `{arguments.get('horizon')}`），运行批次 `{res.get('run_id')}`。"
        if tool_name == "forecast_train_model":
            return (
                f"模型训练已完成并落盘：`{res.get('model_id')}`（策略 `{res.get('strategy')}`，状态 `{res.get('model_status')}`，"
                f"样本 `{res.get('sample_count')}`，季相 `{res.get('polar_season_phase')}`）。"
            )
        if tool_name == "forecast_run_rolling_update":
            return (
                f"跨季滚动更新已完成：共处理 `{res.get('total', 0)}` 个模型，已切新版 `{res.get('activated', 0)}`，"
                f"防退化保旧 `{res.get('kept_previous', 0)}`，失败 `{res.get('failed', 0)}`。"
            )
        if tool_name == "forecast_publish_ensemble":
            return f"已正式发布多模型加权集成曲线：批次 `{res.get('published_run_id')}`（写入 `{res.get('published_rows')}` 步）。"
        if tool_name == "forecast_optimize_nwp_weights":
            return f"已按历史实测 `1/RMSE²` 重新定权并更新气象站 `{arguments.get('point_id')}` 的多源 NWP 融合权重。"
        return f"已执行 `{tool_name}` 并完成入库。"

    @staticmethod
    def _suggest_ui_actions(tool_name: str, arguments: dict[str, Any], ctx: dict[str, Any]) -> list[dict[str, Any]]:
        pt = str(arguments.get("point_id") or ctx.get("point_id") or "P001")
        dom = str(arguments.get("domain") or ctx.get("domain") or "renewable")
        if tool_name in {"forecast_get_dispatch", "forecast_get_overview"}:
            return [
                {"type": "navigate", "route": "/screen", "label": "全景大屏"},
                {"type": "navigate", "route": "/home", "domain": dom if dom in {"weather", "renewable", "load"} else "renewable", "point_id": pt, "label": f"{pt} 预测总览"},
            ]
        if tool_name in {"forecast_compare_models", "forecast_publish_ensemble"}:
            return [{"type": "navigate", "route": "/evaluation", "domain": dom if dom in {"weather", "renewable", "load"} else "renewable", "point_id": pt, "label": "精度评价"}]
        if tool_name == "forecast_get_realtime_monitor":
            return [{"type": "navigate", "route": "/realtime-monitor", "point_id": pt, "label": "四线监视"}]
        if tool_name in {"forecast_compare_nwp_sources", "forecast_optimize_nwp_weights"}:
            return [{"type": "navigate", "route": "/points", "domain": "weather", "point_id": pt, "label": "气象站与 NWP"}]
        if tool_name in {"forecast_train_model", "forecast_run_rolling_update", "forecast_list_models_and_runs"}:
            return [
                {"type": "navigate", "route": "/training", "point_id": pt, "label": "模型训练"},
                {"type": "navigate", "route": "/logs", "log_tab": "updates", "label": "滚动审计日志"},
            ]
        if tool_name == "forecast_run_prediction":
            return [{"type": "navigate", "route": "/launch", "point_id": pt, "label": "算法启动"}]
        return []

    @staticmethod
    def _dedupe_actions(actions: list[dict[str, Any]]) -> list[dict[str, Any]]:
        seen: set[str] = set()
        out: list[dict[str, Any]] = []
        for a in actions:
            key = f"{a.get('type')}:{a.get('route')}:{a.get('label')}"
            if key not in seen:
                seen.add(key)
                out.append(a)
        return out[:4]
