const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');

const fardDirectory = path.resolve(__dirname, '..', 'storage', 'fards');

function resolveFardFilePath(filePath) {
  const resolvedPath = path.resolve(filePath);
  if (path.dirname(resolvedPath) !== fardDirectory) {
    throw new Error('Fard file path is outside private storage.');
  }
  return resolvedPath;
}

function getFardFilePath(docId) {
  if (typeof docId !== 'string' || !/^FARD-\d{4}-\d{6}$/.test(docId)) {
    throw new Error('Invalid Fard Document ID.');
  }
  return resolveFardFilePath(path.resolve(fardDirectory, `${docId}.pdf`));
}

function formatArea(sqft) {
  let remainder = Math.round(Number(sqft) * 100) / 100;
  if (!Number.isFinite(remainder) || remainder < 0) return '0 sq ft';
  const kanal = Math.floor(remainder / 5445);
  remainder = Number((remainder - kanal * 5445).toFixed(2));
  const marla = Math.floor(remainder / 272.25);
  remainder = Number((remainder - marla * 272.25).toFixed(2));
  const parts = [];
  if (kanal) parts.push(`${kanal} Kanal`);
  if (marla) parts.push(`${marla} Marla`);
  if (remainder >= 0.01) parts.push(`${remainder.toLocaleString('en-US')} sq ft`);
  if (!parts.length) parts.push('0 sq ft');
  return `${parts.join(', ')} (${Number(sqft).toLocaleString('en-US')} sq ft)`;
}

function maskCnic(cnic) {
  const digits = String(cnic || '').replace(/\D/g, '');
  return digits.length === 13
    ? `${digits.slice(0, 5)}-*******-${digits.slice(-1)}`
    : '*******';
}

async function generateFardPdf(data) {
  fs.mkdirSync(fardDirectory, { recursive: true });
  const filePath = getFardFilePath(data.docId);
  const qrDataUrl = await QRCode.toDataURL(data.verifyUrl, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 180,
  });

  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 42,
      compress: false,
      info: { Title: data.docId },
    });
    const stream = fs.createWriteStream(filePath);
    stream.on('finish', resolve);
    stream.on('error', reject);
    doc.pipe(stream);

    doc.fontSize(15).font('Helvetica-Bold').text('DIGITAL SAHOOLAT CENTER', { align: 'center' });
    doc.fontSize(11).text('OFFICIAL FARD (RECORD OF RIGHTS)', { align: 'center' });
    doc.moveDown(0.6);
    doc.fontSize(9).font('Helvetica');
    doc.text(`Document ID: ${data.docId}`, { continued: true });
    doc.text(`    Purpose: ${data.purpose}`, { align: 'right' });
    doc.text(`1Bill PSID: ${data.psid}`, { continued: true });
    doc.text(`    Bank Reference: ${data.bankRef}`, { align: 'right' });
    doc.text(`Payment Channel: ${data.channel}`, { continued: true });
    doc.text(`    Fee Paid: Rs. ${Number(data.feeAmount).toLocaleString('en-US')}`, { align: 'right' });
    doc.text(`Treasury: ${data.treasuryHead}`);
    doc.text(`Issued: ${data.issuedAt}    Valid Until: ${data.validUntil}`);
    doc.moveDown(0.7);

    doc.font('Helvetica-Bold').text('FULL LOCATION');
    doc.font('Helvetica').text(`${data.location.province} -> ${data.location.district} -> ${data.location.tehsil} -> ${data.location.moza}`);
    doc.moveDown(0.5);
    doc.font('Helvetica-Bold').text('PARCEL DETAILS');
    doc.font('Helvetica');
    doc.text(`Khewat No: ${data.parcel.khewatNo}    Khatooni No: ${data.parcel.khatooniNo}    Khasra No: ${data.parcel.khasraNo}`);
    doc.text(`Exact Area: ${formatArea(data.parcel.areaSqft)}    Land Type: ${data.parcel.landType}`);
    doc.text(`Status: ${data.parcel.status}    Mortgaged: ${data.parcel.isMortgaged ? 'Yes' : 'No'}    Disputed: ${data.parcel.isDisputed ? 'Yes' : 'No'}`);
    doc.moveDown(0.7);

    doc.font('Helvetica-Bold').text('CURRENT OWNERS');
    doc.moveDown(0.25);
    data.owners.forEach((owner) => {
      doc.font('Helvetica').text(`${owner.ownerName} | CNIC: ${maskCnic(owner.ownerCnic)} | Share: ${owner.shareNumerator}/${owner.shareDenominator}`);
    });
    doc.moveDown(0.5);

    doc.image(qrDataUrl, 42, 650, { width: 100 });
    doc.fontSize(8).text('Scan QR or visit /verify.html to verify live status & SHA-256 file integrity.', 150, 668, { width: 400 });
    doc.text('FYP Prototype / Demo Record', 150, 704, { width: 400 });
    doc.end();
  });

  const sha256Hash = crypto.createHash('sha256')
    .update(fs.readFileSync(resolveFardFilePath(filePath)))
    .digest('hex');
  return { filePath, sha256Hash };
}

module.exports = {
  generateFardPdf,
  formatArea,
  maskCnic,
  getFardFilePath,
  resolveFardFilePath,
};
