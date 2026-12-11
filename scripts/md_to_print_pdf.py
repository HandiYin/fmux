#!/usr/bin/env python3
"""Compile Markdown paper briefings (with embedded figures & LaTeX math)
into publication-grade, print-ready A4 PDFs using headless Google Chrome + KaTeX.

Usage:
  python3 scripts/md_to_print_pdf.py <input.md> <output.pdf>
  python3 scripts/md_to_print_pdf.py --paper-dir <dir>
"""
from __future__ import annotations

import argparse
import html
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path

REDUNDANT_TITLE_PREFIX_RE = re.compile(
    r"^(?:文献精读|论文精读|论文速读|精读报告|Paper\s+Briefing)\s*[:：\-—|｜]\s*",
    re.IGNORECASE,
)

KATEX_CDN_BASE = "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist"

PRINT_CSS = """
@page {
  size: A4;
  margin: 15mm 15mm 17mm 15mm;
  @bottom-center {
    content: counter(page) " / " counter(pages);
    font-family: "Noto Sans CJK SC", "DejaVu Sans", sans-serif;
    font-size: 8.5pt;
    color: #6B7280;
  }
}
* { box-sizing: border-box; }
body {
  font-family: "Noto Sans CJK SC", "Noto Sans CJK HK", "DejaVu Sans", sans-serif;
  font-size: 9.6pt;
  line-height: 1.56;
  color: #181C26;
  background: #FFFFFF;
  margin: 0;
  padding: 0;
}
h1 {
  font-size: 16.5pt;
  line-height: 1.3;
  color: #111827;
  border-bottom: 2px solid #4E5BD5;
  padding-bottom: 6px;
  margin: 0 0 10px 0;
  page-break-after: avoid;
  break-after: avoid;
}
h2 {
  font-size: 12.6pt;
  color: #1E293B;
  margin: 16px 0 7px 0;
  padding-bottom: 3px;
  border-bottom: 1px solid #E2E8F0;
  page-break-after: avoid;
  break-after: avoid;
}
h3 {
  font-size: 10.8pt;
  color: #312E81;
  margin: 12px 0 5px 0;
  page-break-after: avoid;
  break-after: avoid;
}
h4 {
  font-size: 9.8pt;
  color: #334155;
  margin: 10px 0 4px 0;
  page-break-after: avoid;
  break-after: avoid;
}
p { margin: 5px 0 7px 0; text-align: justify; }
ul, ol { margin: 4px 0 8px 0; padding-left: 18px; }
li { margin: 3px 0; }
blockquote {
  margin: 7px 0 9px 0;
  padding: 7px 11px;
  background: #F6F7FA;
  border-left: 3.5px solid #4E5BD5;
  border-radius: 0 5px 5px 0;
  color: #1F2937;
  font-size: 9.2pt;
  break-inside: avoid;
}
blockquote p { margin: 2px 0; }
table {
  width: 100%;
  border-collapse: collapse;
  margin: 8px 0 11px 0;
  font-size: 8.4pt;
  line-height: 1.38;
  break-inside: avoid;
}
thead { display: table-header-group; }
tr { break-inside: avoid; }
th, td {
  border: 1px solid #DCE2EC;
  padding: 5px 7px;
  text-align: left;
  vertical-align: top;
}
th {
  background: #F3F5FA;
  font-weight: 700;
  color: #111827;
}
tr:nth-child(even) td { background: #FAFBFD; }
code {
  font-family: "DejaVu Sans Mono", monospace;
  font-size: 8.4pt;
  background: #F1F5F9;
  padding: 1px 4px;
  border-radius: 3px;
  color: #0F172A;
}
pre {
  background: #F8FAFC;
  border: 1px solid #E2E8F0;
  border-radius: 5px;
  padding: 8px 10px;
  font-size: 8.0pt;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
  break-inside: avoid;
}
pre code { background: none; padding: 0; }
figure {
  margin: 10px 0 10px 0;
  text-align: center;
  break-inside: avoid;
}
figure img {
  max-width: 100%;
  max-height: 108mm;
  width: auto;
  height: auto;
  border: 1px solid #E5E7EB;
  border-radius: 6px;
}
hr {
  border: none;
  border-top: 1px dashed #CBD5E1;
  margin: 14px 0;
}
a { color: #4E5BD5; text-decoration: none; }
.katex-display { margin: 8px 0 !important; overflow: hidden !important; }
.katex { font-size: 1.0em !important; }
"""


def strip_redundant_title_prefix(title: str) -> str:
    cleaned = REDUNDANT_TITLE_PREFIX_RE.sub("", title.strip()).strip()
    return cleaned or title.strip()


def find_local_katex_dir() -> Path | None:
    repo_root = Path(__file__).resolve().parent.parent
    candidates = [
        os.environ.get("KATEX_DIR", "").strip(),
        str(repo_root / "node_modules" / "katex" / "dist"),
        str(repo_root / "src" / "web" / "assets" / "katex"),
        "/usr/share/javascript/katex",
        "/usr/local/share/katex",
    ]
    for raw in candidates:
        if not raw:
            continue
        p = Path(raw)
        if (
            (p / "katex.min.css").is_file()
            and (p / "katex.min.js").is_file()
            and (p / "contrib" / "auto-render.min.js").is_file()
        ):
            return p.resolve()
    return None


def is_local_proxy_open(host: str = "127.0.0.1", port: int = 7897, timeout: float = 0.25) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def find_chrome_binary() -> str:
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    raise RuntimeError("未找到 google-chrome / chromium 可执行文件")


def is_complete_pdf(pdf_path: Path) -> bool:
    try:
        st = pdf_path.stat()
        if st.st_size < 10:
            return False
        with pdf_path.open("rb") as f:
            head = f.read(5)
            if head != b"%PDF-":
                return False
            tail_len = min(st.st_size, 4096)
            f.seek(st.st_size - tail_len)
            tail = f.read(tail_len)
            return b"%%EOF" in tail
    except OSError:
        return False


def md_to_html_body(md_text: str, base_dir: Path | None = None) -> tuple[str, str]:
    """Convert Markdown to HTML while preserving LaTeX $...$ and $$...$$ intact.
    Returns (html_body, doc_title).
    """
    math_store: list[str] = []

    def stash_math(m: re.Match[str]) -> str:
        idx = len(math_store)
        math_store.append(m.group(0))
        return f"@@MATH{idx}@@"

    text = re.sub(r"\$\$[\s\S]*?\$\$", stash_math, md_text)
    text = re.sub(r"(?<!\\)\$(?!\$)([^\n$]+?)(?<!\\)\$", stash_math, text)

    lines = text.splitlines()
    out: list[str] = []
    i = 0
    n = len(lines)
    doc_title = ""
    h1_stripped = False

    def inline_fmt(s: str) -> str:
        s = html.escape(s)
        s = re.sub(r"&lt;br\s*/?&gt;", "<br/>", s)

        def _img_sub(m: re.Match[str]) -> str:
            alt, raw_path = m.group(1), m.group(2).strip()
            if raw_path.startswith(("http://", "https://", "file://", "data:")):
                src = raw_path
            elif raw_path.startswith("/"):
                src = f"file://{raw_path}"
            elif base_dir is not None:
                src = f"file://{(base_dir / raw_path).resolve()}"
            else:
                src = raw_path
            return f'<figure><img src="{src}" alt="{alt}"/></figure>'

        s = re.sub(r"!\[([^\]]*)\]\(([^)]+)\)", _img_sub, s)
        s = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r'<a href="\2">\1</a>', s)
        s = re.sub(r"`([^`]+)`", r"<code>\1</code>", s)
        s = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", s)
        s = re.sub(r"(?<!\*)\*([^*]+)\*(?!\*)", r"<em>\1</em>", s)
        return s

    while i < n:
        line = lines[i]
        stripped = line.strip()
        if not stripped:
            i += 1
            continue
        if stripped == "---":
            out.append("<hr/>")
            i += 1
            continue
        if stripped.startswith("```"):
            code_lines = []
            i += 1
            while i < n and not lines[i].strip().startswith("```"):
                code_lines.append(html.escape(lines[i]))
                i += 1
            i += 1
            out.append("<pre><code>" + "\n".join(code_lines) + "</code></pre>")
            continue
        m_h = re.match(r"^(#{1,4})\s+(.*)$", stripped)
        if m_h:
            lvl = len(m_h.group(1))
            heading_text = m_h.group(2)
            if lvl == 1 and not h1_stripped:
                heading_text = strip_redundant_title_prefix(heading_text)
                h1_stripped = True
                if not doc_title:
                    doc_title = heading_text
            out.append(f"<h{lvl}>{inline_fmt(heading_text)}</h{lvl}>")
            i += 1
            continue
        if stripped.startswith(">"):
            bq = []
            while i < n and lines[i].strip().startswith(">"):
                bq.append(inline_fmt(lines[i].strip()[1:].strip()))
                i += 1
            out.append("<blockquote><p>" + "<br/>".join(bq) + "</p></blockquote>")
            continue
        if "|" in stripped and i + 1 < n and re.match(r"^\|?[\s:|-]+\|[\s:|-]*$", lines[i + 1].strip()):
            hdr = [c.strip() for c in stripped.strip("|").split("|")]
            i += 2
            rows = []
            while i < n and "|" in lines[i].strip() and lines[i].strip():
                rows.append([c.strip() for c in lines[i].strip().strip("|").split("|")])
                i += 1
            tbl = ["<table><thead><tr>" + "".join(f"<th>{inline_fmt(c)}</th>" for c in hdr) + "</tr></thead><tbody>"]
            for r in rows:
                tbl.append("<tr>" + "".join(f"<td>{inline_fmt(c)}</td>" for c in r) + "</tr>")
            tbl.append("</tbody></table>")
            out.append("\n".join(tbl))
            continue
        if re.match(r"^[-*]\s+", stripped):
            items = []
            while i < n and re.match(r"^\s*[-*]\s+", lines[i]):
                item_txt = re.sub(r"^\s*[-*]\s+", "", lines[i])
                items.append(f"<li>{inline_fmt(item_txt)}</li>")
                i += 1
            out.append("<ul>" + "".join(items) + "</ul>")
            continue
        m_ol = re.match(r"^(\d+)\.\s+", stripped)
        if m_ol:
            start_num = int(m_ol.group(1))
            items = []
            while i < n and re.match(r"^\s*\d+\.\s+", lines[i]):
                item_txt = re.sub(r"^\s*\d+\.\s+", "", lines[i])
                items.append(f"<li>{inline_fmt(item_txt)}</li>")
                i += 1
            start_attr = f' start="{start_num}"' if start_num != 1 else ""
            out.append(f"<ol{start_attr}>" + "".join(items) + "</ol>")
            continue
        if stripped.startswith("!["):
            out.append(inline_fmt(stripped))
            i += 1
            continue
        if re.fullmatch(r"@@MATH\d+@@", stripped):
            out.append(f"<p>{stripped}</p>")
            i += 1
            continue
        para = [inline_fmt(stripped)]
        i += 1
        while i < n and lines[i].strip() and not re.match(
            r"^(#{1,4}\s|>|[-*]\s|\d+\.\s|```|---|!\[|\|)", lines[i].strip()
        ):
            para.append(inline_fmt(lines[i].strip()))
            i += 1
        out.append("<p>" + " ".join(para) + "</p>")

    html_body = "\n".join(out)
    for idx, m_str in enumerate(math_store):
        safe_math = html.escape(m_str, quote=False)
        html_body = html_body.replace(f"@@MATH{idx}@@", safe_math)
        if doc_title:
            doc_title = doc_title.replace(f"@@MATH{idx}@@", m_str)
    return html_body, doc_title


def compile_md_to_pdf(md_path: Path, pdf_path: Path) -> Path:
    md_path = Path(md_path).resolve()
    pdf_path = Path(pdf_path).resolve()
    if not md_path.is_file():
        raise FileNotFoundError(f"输入 Markdown 文件不存在: {md_path}")

    md_text = md_path.read_text(encoding="utf-8")
    body, doc_title = md_to_html_body(md_text, base_dir=md_path.parent)
    page_title = doc_title or md_path.stem
    base_href = f"file://{md_path.parent}/"

    local_katex = find_local_katex_dir()
    if local_katex is not None:
        katex_base = f"file://{local_katex}"
    else:
        katex_base = KATEX_CDN_BASE

    full_html = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<base href="{base_href}"/>
<title>{html.escape(page_title)}</title>
<link rel="stylesheet" href="{katex_base}/katex.min.css">
<script defer src="{katex_base}/katex.min.js"></script>
<script defer src="{katex_base}/contrib/auto-render.min.js"
  onload="renderMathInElement(document.body, {{delimiters:[{{left:'$$',right:'$$',display:true}},{{left:'$',right:'$',display:false}}], throwOnError:false}});"></script>
<style>{PRINT_CSS}</style>
</head>
<body>
{body}
</body>
</html>"""

    chrome_bin = find_chrome_binary()
    pdf_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_pdf = pdf_path.parent / f".tmp-print-{os.getpid()}-{secrets.token_hex(4)}.pdf"

    with tempfile.NamedTemporaryFile("w", suffix=".html", delete=False, encoding="utf-8") as tf:
        tf.write(full_html)
        html_file = Path(tf.name)

    try:
        cmd = [
            chrome_bin,
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--allow-file-access-from-files",
            "--virtual-time-budget=6000",
            "--no-pdf-header-footer",
        ]
        if local_katex is None:
            proxy_url = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY") or os.environ.get("http_proxy") or os.environ.get("HTTP_PROXY")
            if not proxy_url and is_local_proxy_open("127.0.0.1", 7897):
                proxy_url = "http://127.0.0.1:7897"
            if proxy_url:
                cmd.append(f"--proxy-server={proxy_url}")
        cmd.extend([
            f"--print-to-pdf={tmp_pdf}",
            f"file://{html_file}",
        ])
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
        if res.returncode != 0:
            err_tail = (res.stderr or res.stdout or "").strip()[-400:]
            raise RuntimeError(f"Chrome 渲染 PDF 失败 (exit={res.returncode}): {err_tail}")
        if not is_complete_pdf(tmp_pdf):
            raise RuntimeError("生成的 PDF 校验失败（文件为空或缺少 %PDF- / %%EOF）")
        os.replace(tmp_pdf, pdf_path)
        size_kb = pdf_path.stat().st_size // 1024
        print(f"Compiled PDF: {pdf_path} ({size_kb} KB)")
        return pdf_path
    finally:
        html_file.unlink(missing_ok=True)
        tmp_pdf.unlink(missing_ok=True)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="将论文精读 Markdown 编译为可打印 A4 PDF (briefing_print.pdf)"
    )
    parser.add_argument("input_md", nargs="?", help="输入 Markdown 文件路径")
    parser.add_argument("output_pdf", nargs="?", help="输出 PDF 文件路径")
    parser.add_argument(
        "--paper-dir",
        dest="paper_dir",
        help="论文目录（默认编译 <dir>/README.md -> <dir>/briefing_print.pdf）",
    )
    args = parser.parse_args(argv)
    if args.paper_dir:
        pdir = Path(args.paper_dir)
        in_md = Path(args.input_md) if args.input_md else (pdir / "README.md")
        out_pdf = Path(args.output_pdf) if args.output_pdf else (pdir / "briefing_print.pdf")
        args.resolved_input = in_md
        args.resolved_output = out_pdf
    elif args.input_md and args.output_pdf:
        args.resolved_input = Path(args.input_md)
        args.resolved_output = Path(args.output_pdf)
    else:
        parser.error("请提供 <input.md> <output.pdf> 或 --paper-dir <dir>")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        compile_md_to_pdf(args.resolved_input, args.resolved_output)
        return 0
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
