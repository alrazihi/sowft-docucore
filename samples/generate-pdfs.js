const fs = require("fs");
const path = require("path");
const { PDFDocument, StandardFonts } = require("pdf-lib");
(async () => {
  const dir = __dirname;

  const doc = await PDFDocument.create();
  doc.setTitle("Sowft DocuCore sample");
  doc.setAuthor("Sowft DocuCore samples");
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const lines = [
    "Hello DocuCore",
    "This is a text-based sample PDF.",
    "Le café français coûte très cher à Noël.",
    "Bonjour tout le monde.",
  ];
  lines.forEach((line, i) => {
    page.drawText(line, { x: 50, y: 760 - i * 40, font, size: 18 });
  });
  fs.writeFileSync(path.join(dir, "text-en-fr.pdf"), await doc.save({ useObjectStreams: false }));
  console.log("wrote text-en-fr.pdf");

  const doc2 = await PDFDocument.create();
  const pngBytes = fs.readFileSync(path.join(dir, "arabic.png"));
  const img = await doc2.embedPng(pngBytes);
  const page2 = doc2.addPage([850, 550]);
  page2.drawImage(img, { x: 25, y: 125, width: 800, height: 300 });
  fs.writeFileSync(path.join(dir, "scan-arabic.pdf"), await doc2.save({ useObjectStreams: false }));
  console.log("wrote scan-arabic.pdf");
})();
