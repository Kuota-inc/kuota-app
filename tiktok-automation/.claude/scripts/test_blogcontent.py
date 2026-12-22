"""python -X utf8 .claude/scripts/test_blogcontent.py  (sin red: no toca Supabase)"""
import json, tempfile
from pathlib import Path

import blogcontent as b

with tempfile.TemporaryDirectory() as d:
    b.ROOT = Path(d).resolve()
    (b.ROOT / "news").mkdir()
    (b.ROOT / "consejos-financieros").mkdir()
    (b.ROOT / "news" / "a.md").write_text(
        "# Noticias\n\n## 1. Sube el tomate\nFormato: norma | Prioridad: alta\n\n### Descripción\nTexto.\n\n---\n"
        "## Fuentes no revisadas\nNada.\n", encoding="utf-8")
    (b.ROOT / "consejos-financieros" / "c.md").write_text(
        "## 7. Fía con límite.\n\n**Target:** Dueño de MYPE\n\n**Error:** fiar sin anotar.\n", encoding="utf-8")

    [(n, noticia)] = b.secciones("news/a.md")
    assert (n, noticia["tipo"], noticia["pilar"], noticia["estado"]) == (1, "noticia", "norma", "Idea")
    assert "### Descripción" in noticia["detalle"] and "Fuentes no revisadas" not in noticia["detalle"]
    [(n, consejo)] = b.secciones("consejos-financieros/c.md")
    assert (n, consejo["pilar"], consejo["fuente"]) == (7, "Dueño de MYPE", "consejos-financieros/c.md#7")

    calls = []
    b.api = lambda method, query, body=None, prefer="": calls.append((method, query, body)) or ([{"id": 42, "titulo": "t", "responsable": "r", "estado": "Guion"}] if method == "GET" else [])
    assert b.idea_id('consejos-financieros/c.md · consejo #7 "Fía"') == 42
    assert b.idea_id("Blogcontent/articulos/x.md") is None
    # reservar_cli exits here because the fake api reserves nothing
    calls.clear()
    try:
        b.reservar_cli("video", "Fiar con tope", "consejos-financieros/c.md#7")
    except SystemExit:
        pass
    assert any(m == "POST" and body[0].get("idea_id") == 42 for m, _, body in calls)

# metricas: saves videos and account days; only a waiting script is touched in the registro
writes = []
def fake(method, query, body=None, prefer="", table="registro"):
    if method == "GET":
        return [{"id": 1, "clave": "la-calle-me-debe-fiar-con-limite", "url": None},
                {"id": 2, "clave": "ya", "url": "https://t/video/3"}]
    writes.append((method, table, query, body))
    return []
b.api = fake
with tempfile.TemporaryDirectory() as d:
    f = Path(d) / "v.json"
    f.write_text(json.dumps({"videos": [{"item_id": i, "create_time": "1796495740", "share_url": f"https://t/video/{i}?utm=x",
                                         "caption": c, "video_views": 5} for i, c in
                                        (("1", "La calle me debe — fía bien #x"), ("2", ""), ("3", "ya"))],
                             "cuenta": [{"date": "2026-12-05", "video_views": 547}]}), encoding="utf-8")
    b.metricas(str(f))
assert writes[0][1] == "metricas" and len(writes[0][3]) == 3 and writes[0][3][0]["vistas"] == 5
assert writes[1][1] == "metricas_cuenta" and writes[1][3][0]["vistas"] == 547
assert writes[2][:3] == ("PATCH", "registro", "id=eq.1") and writes[2][3]["url"] == "https://t/video/1"
assert len(writes) == 3

# the CRM's team diagram is hand-written: every agent and skill of the repo must be in it
repo = Path(__file__).resolve().parents[2]
page = (repo / "dashboard" / "api" / "index.js").read_text(encoding="utf-8")
names = [f.stem for f in (repo / ".claude" / "agents").glob("*.md")] + [f.parent.name for f in (repo / ".claude" / "skills").glob("*/SKILL.md")]
assert not [n for n in names if f'"{n}"' not in page], [n for n in names if f'"{n}"' not in page]

print("OK")
