#!/usr/bin/env python3
"""技能索引：列出所有技能的 name / 目录 / description，用于建技能前查重。

用法：
    python skill_index.py                # 表格输出
    python skill_index.py --grep 部署     # 按关键词过滤（name + description）
    python skill_index.py --json          # 机器可读
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

DEFAULT_ROOT = Path.home() / ".config" / "opencode" / "skills"


def parse_frontmatter(text: str) -> dict[str, str]:
    if not text.lstrip().startswith("---"):
        return {}
    parts = text.lstrip().split("---", 2)
    if len(parts) < 3:
        return {}
    meta: dict[str, str] = {}
    key = None
    for line in parts[1].splitlines():
        if not line.strip():
            continue
        if re.match(r"^\s", line) and key:
            meta[key] += " " + line.strip()
            continue
        m = re.match(r"^([A-Za-z_][\w-]*)\s*:\s*(.*)$", line)
        if m:
            key, meta[key] = m.group(1), m.group(2).strip().strip("'\"")
    return meta


def load(root: Path) -> list[dict]:
    rows = []
    if not root.is_dir():
        return rows
    for d in sorted(root.iterdir()):
        f = d / "SKILL.md"
        if not (d.is_dir() and f.is_file()):
            continue
        meta = parse_frontmatter(f.read_text(encoding="utf-8", errors="replace"))
        rows.append({
            "name": meta.get("name", d.name),
            "dir": d.name,
            "description": meta.get("description", ""),
            "agent_created": meta.get("agent_created", ""),
            "path": str(f),
        })
    return rows


def main() -> int:
    ap = argparse.ArgumentParser(description="技能索引 / 查重")
    ap.add_argument("--root", default=str(DEFAULT_ROOT))
    ap.add_argument("--grep", default="", help="按关键词过滤")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--width", type=int, default=110, help="description 截断宽度")
    args = ap.parse_args()

    rows = load(Path(args.root))
    if args.grep:
        kw = args.grep.lower()
        rows = [r for r in rows if kw in r["name"].lower() or kw in r["description"].lower()]

    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
        return 0

    print(f"技能根目录：{args.root}（{len(rows)} 个）\n")
    for i, r in enumerate(rows, 1):
        flag = "" if r["agent_created"] == "true" else "  [非 agent_created]"
        desc = r["description"].replace("\n", " ")
        if len(desc) > args.width:
            desc = desc[: args.width] + "…"
        print(f"{i:>2}. {r['name']}{flag}")
        print(f"    {desc}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
