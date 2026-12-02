#!/usr/bin/env python3
"""技能质量门禁：检查 SKILL.md 的 frontmatter、触发词、正文结构与敏感信息。

用法：
    python check_skill.py <技能目录或 SKILL.md> [更多路径...]
    python check_skill.py                 # 扫描默认技能根目录下所有技能

退出码：0 = 通过（可能有 WARN），1 = 有 FAIL。
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

DEFAULT_ROOT = Path.home() / ".config" / "opencode" / "skills"

TRIGGER_WORDS = (
    "当", "使用", "必要时", "出现", "需要", "场景", "触发",
    "when", "use", "trigger",
)

SECRET_PATTERNS = [
    (re.compile(r"sk-[A-Za-z0-9_\-]{16,}"), "疑似 API Key (sk-...)"),
    (re.compile(r"AKIA[0-9A-Z]{16}"), "疑似 AWS Access Key"),
    (re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"), "疑似 GitHub Token"),
    (re.compile(r"(?i)(password|passwd|secret|token)\s*[=:]\s*['\"]?[^\s'\"<>]{8,}"), "疑似硬编码口令/Token"),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"), "私钥内容"),
]

REQUIRED_SECTIONS = [("何时使用", "必须写清触发条件", True), ("步骤", "必须给出可执行步骤", True),
                     ("坑", "建议记录踩过的坑", False), ("验证", "建议给出验证方式", False)]


def parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    if not text.lstrip().startswith("---"):
        return {}, text
    parts = text.lstrip().split("---", 2)
    if len(parts) < 3:
        return {}, text
    raw, body = parts[1], parts[2]
    meta: dict[str, str] = {}
    key = None
    for line in raw.splitlines():
        if not line.strip():
            continue
        if re.match(r"^\s", line) and key:           # 续行
            meta[key] += " " + line.strip()
            continue
        m = re.match(r"^([A-Za-z_][\w-]*)\s*:\s*(.*)$", line)
        if m:
            key = m.group(1)
            meta[key] = m.group(2).strip().strip("'\"")
    return meta, body


def check_one(target: Path) -> tuple[list[str], list[str], list[str]]:
    """返回 (FAIL 列表, WARN 列表, INFO 列表)。"""
    fails: list[str] = []
    warns: list[str] = []
    infos: list[str] = []

    target = target.resolve()
    path = target / "SKILL.md" if target.is_dir() else target
    if not path.is_file():
        return [f"找不到文件：{path}"], [], []

    text = path.read_text(encoding="utf-8", errors="replace")
    meta, body = parse_frontmatter(text)
    dirname = path.parent.name

    if not meta:
        fails.append("缺少 YAML frontmatter（文件开头必须是 --- 包裹的元数据）")
    for key in ("name", "description", "agent_created"):
        if not meta.get(key):
            fails.append(f"frontmatter 缺少 {key}（agent_created 缺失会导致该技能无法被本工具修改/删除）")

    name = meta.get("name", "")
    if name and name != dirname:
        warns.append(f"name 与目录名不一致：name={name!r} 目录={dirname!r}")
    if name and not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", name):
        warns.append(f"name 不是 kebab-case：{name!r}")

    desc = meta.get("description", "")
    if desc:
        if len(desc) < 20:
            fails.append(f"description 过短（{len(desc)} 字），无法用于自动加载")
        elif len(desc) < 40:
            warns.append(f"description 偏短（{len(desc)} 字），建议补「什么情况下用」")
        elif len(desc) > 600:
            warns.append(f"description 过长（{len(desc)} 字），模型匹配会变钝，建议压到 300 字内")
        if not any(w in desc for w in TRIGGER_WORDS):
            fails.append("description 缺少触发信号（没有「当…时使用 / 需要 / 出现」这类词），技能不会被正确加载")
        if not re.search(r"(。|\.)?\s*(当|when)", desc, re.I):
            warns.append("description 建议显式包含「当……时使用」句式")

    if len(body.strip()) < 300:
        warns.append(f"正文偏短（{len(body.strip())} 字），可能缺少可执行细节")

    for title, why, must in REQUIRED_SECTIONS:
        if f"## {title}" not in body:
            (fails if must else warns).append(f"缺少小节「## {title}」：{why}")

    for pattern, label in SECRET_PATTERNS:
        hits = pattern.findall(text)
        if hits:
            sample = str(hits[0])[:24]
            fails.append(f"疑似敏感信息：{label}（{sample}…），改用 <占位符>")

    if "agent_created: true" not in text:
        warns.append("agent_created 不是 true，skill.manage 将拒绝修改/删除该技能")

    infos.append(f"description {len(desc)} 字 · 正文 {len(body.strip())} 字")
    return fails, warns, infos


def iter_targets(root: Path) -> list[Path]:
    return sorted(p for p in root.iterdir() if p.is_dir() and (p / "SKILL.md").is_file())


def main() -> int:
    ap = argparse.ArgumentParser(description="SKILL.md 质量门禁")
    ap.add_argument("targets", nargs="*", help="技能目录或 SKILL.md；留空则扫描默认根目录")
    ap.add_argument("--root", default=str(DEFAULT_ROOT), help=f"默认技能根目录（{DEFAULT_ROOT}）")
    args = ap.parse_args()

    targets = [Path(t).resolve() for t in args.targets] or iter_targets(Path(args.root).resolve())
    if not targets:
        print(f"没有找到任何技能：{args.root}")
        return 1

    total_fail = 0
    for target in targets:
        fails, warns, infos = check_one(target)
        title = target.name if target.is_dir() else target.parent.name
        print(f"\n=== {title} ===")
        for line in infos:
            print(f"  INFO  {line}")
        for line in fails:
            print(f"  FAIL  {line}")
        for line in warns:
            print(f"  WARN  {line}")
        if not fails and not warns:
            print("  PASS  全部检查通过")
        elif not fails:
            print("  PASS  （有警告，可接受）")
        total_fail += len(fails)

    print(f"\n合计 {len(targets)} 个技能，FAIL {total_fail} 项")
    return 1 if total_fail else 0


if __name__ == "__main__":
    raise SystemExit(main())
