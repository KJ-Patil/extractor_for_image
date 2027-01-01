import ExcelJS from "exceljs";
import { NextRequest, NextResponse } from "next/server";
export const runtime = "nodejs";
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const fallbackName = String(body.defaultName || "").trim() || "STUDENT";
    if (!rows.length) return NextResponse.json({ error: "No rows to export" }, { status: 400 });
    const workbook = new ExcelJS.Workbook();
    workbook.creator = "WhatsApp Excel Local";
    const sheet = workbook.addWorksheet("Contacts");
    sheet.columns = [
      { header: "Full Name", key: "name", width: 34 },
      { header: "Mobile Number", key: "phone", width: 24 },
    ];
    sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
    sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF176B48" } };
    for (const row of rows) {
      sheet.addRow({ name: String(row.name || "").trim() || fallbackName, phone: String(row.phone || "") });
    }
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        row.getCell(2).numFmt = "@";
        row.eachCell(cell => { cell.alignment = { vertical: "middle" }; });
      }
    });
    sheet.autoFilter = "A1:B1";
    sheet.views = [{ state: "frozen", ySplit: 1 }];
    const buffer = await workbook.xlsx.writeBuffer();
    const bytes = new Uint8Array(buffer);
    return new NextResponse(bytes, {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": 'attachment; filename="WhatsApp_Contacts.xlsx"'
      }
    });
  } catch {
    return NextResponse.json({ error: "Excel export failed" }, { status: 500 });
  }
}