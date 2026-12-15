"""Synthetic office read/write/render smoke; no client data, macros or model calls."""
import json
from pathlib import Path
import subprocess
import tempfile


def main():
    import connectorx  # noqa: F401
    import fastexcel  # noqa: F401
    import pandas  # noqa: F401
    import polars  # noqa: F401
    import rost_io  # noqa: F401
    from docx import Document
    from openpyxl import Workbook, load_workbook
    from pptx import Presentation
    from pypdf import PdfReader
    import pypdfium2
    from reportlab.pdfgen import canvas
    with tempfile.TemporaryDirectory(prefix="rost-office-smoke-") as name:
        root = Path(name)
        workbook = Workbook(); workbook.active["A1"] = "Synthetic"; workbook.save(root / "table.xlsx")
        if load_workbook(root / "table.xlsx").active["A1"].value != "Synthetic": raise ValueError("XLSX readback failed")
        document = Document(); document.add_paragraph("Rost synthetic document"); document.save(root / "document.docx")
        if Document(root / "document.docx").paragraphs[0].text != "Rost synthetic document": raise ValueError("DOCX readback failed")
        slides = Presentation(); slides.slides.add_slide(slides.slide_layouts[0]).shapes.title.text = "Synthetic"
        slides.save(root / "slides.pptx")
        if len(Presentation(root / "slides.pptx").slides) != 1: raise ValueError("PPTX readback failed")
        pdf = canvas.Canvas(str(root / "direct.pdf")); pdf.drawString(50, 700, "Synthetic PDF"); pdf.save()
        if "Synthetic PDF" not in PdfReader(root / "direct.pdf").pages[0].extract_text(): raise ValueError("PDF readback failed")
        converted = root / "rendered"; converted.mkdir()
        subprocess.run(["soffice", "--headless", f"-env:UserInstallation={(root / 'profile').as_uri()}",
            "--convert-to", "pdf", "--outdir", str(converted), str(root / "document.docx")],
            check=True, timeout=45, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        rendered = converted / "document.pdf"
        if "Rost" not in PdfReader(rendered).pages[0].extract_text(): raise ValueError("LibreOffice conversion failed")
        pdf = pypdfium2.PdfDocument(str(rendered))
        image = pdf[0].render(scale=0.5).to_pil()
        low, high = image.convert("L").getextrema(); image.close(); pdf.close()
        if low == high: raise ValueError("PDF raster is blank")
    print(json.dumps({"status": "office_smoke_passed", "client_data_used": False, "live_model_used": False}))


if __name__ == "__main__": main()
