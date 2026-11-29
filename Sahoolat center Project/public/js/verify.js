const verifyForm = document.querySelector('#verify-form');

if (verifyForm) {
  const documentIdInput = document.querySelector('#document-id');
  const result = document.querySelector('#verification-result');
  const officialRecord = document.querySelector('#official-record');
  const visualChecklist = document.querySelector('#visual-checklist');
  const nonverifiedResult = document.querySelector('#nonverified-result');
  const hashInput = document.querySelector('#document-file');
  const hashResult = document.querySelector('#hash-result');
  const scanButton = document.querySelector('#scan-qr-button');
  const scanner = document.querySelector('#qr-scanner');
  const video = document.querySelector('#qr-video');
  const scannerMessage = document.querySelector('#qr-scanner-message');
  const fallback = document.querySelector('#qr-fallback');
  const fallbackMessage = document.querySelector('#qr-fallback-message');
  const simulateButton = document.querySelector('#simulate-qr-button');
  let cameraStream = null;
  let scanFrame = null;
  let scanning = false;
  let scannerStarting = false;
  let officialHash = '';

  const demoFileContents = 'SAHOOLAT CENTER DEMO FARD\nDocument ID: FARD-DEMO-VALID\nStatus: Verified\n';
  const demoFileHash = 'ba954a45a37f27c16e0764509f0f1955afd3677d4438f19c07608877fc187205';

  function clearHashResult() {
    hashResult.textContent = '';
    hashResult.className = 'hash-result';
  }

  function showResult(documentId, status, statusClass, resultMessage, isOfficialRecord) {
    result.hidden = false;
    officialRecord.hidden = !isOfficialRecord;
    visualChecklist.hidden = !isOfficialRecord;
    nonverifiedResult.hidden = isOfficialRecord;
    officialHash = isOfficialRecord ? demoFileHash : '';

    if (isOfficialRecord) {
      document.querySelector('#result-document-id').textContent = documentId;
      const badge = document.querySelector('#verification-badge');
      badge.className = `verification-badge ${statusClass}`;
      badge.textContent = status;
      document.querySelector('#verification-message').textContent = resultMessage;
      document.querySelector('#official-fingerprint').textContent = officialHash;
    } else {
      document.querySelector('#nonverified-document-id').textContent = documentId;
      const badge = document.querySelector('#nonverified-badge');
      badge.className = `verification-badge ${statusClass}`;
      badge.textContent = status;
      document.querySelector('#nonverified-message').textContent = resultMessage;
    }

    clearHashResult();
  }

  function verifyDocument(rawDocumentId) {
    const documentId = rawDocumentId.trim().toUpperCase();
    if (!documentId) return;

    if (documentId === 'FARD-DEMO-VALID') {
      showResult(documentId, 'Verified', 'badge-verified', 'This demo document is verified. Compare the printed paper against every field below.', true);
    } else if (documentId === 'FARD-DEMO-TAMPER') {
      showResult(documentId, 'Tampered', 'badge-tampered', 'Warning: File hash mismatch. Do not accept this document.', false);
    } else if (documentId === 'FARD-DEMO-EXPIRED') {
      showResult(documentId, 'Expired', 'badge-expired', 'This Fard has passed its validity period.', false);
    } else {
      showResult(documentId, 'Not Found', 'badge-not-found', 'No official document matches this ID.', false);
    }
  }

  function getDocumentIdFromQr(payload) {
    const value = payload.trim();
    try {
      const scannedUrl = new URL(value, window.location.href);
      const documentId = scannedUrl.searchParams.get('id');
      if (documentId) return documentId;
    } catch (error) {
      // Non-URL QR values are treated as raw document IDs.
    }
    return value;
  }

  function stopCamera() {
    scanning = false;
    if (scanFrame !== null) {
      window.cancelAnimationFrame(scanFrame);
      scanFrame = null;
    }
    if (cameraStream) {
      cameraStream.getTracks().forEach((track) => track.stop());
      cameraStream = null;
    }
    video.srcObject = null;
    scanner.hidden = true;
  }

  function showQrFallback(reason) {
    fallbackMessage.textContent = reason || '';
    fallback.hidden = false;
  }

  async function scanVideoFrame(detector) {
    if (!scanning) return;
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      try {
        const codes = await detector.detect(video);
        if (!scanning) return;
        if (codes.length > 0 && codes[0].rawValue) {
          const documentId = getDocumentIdFromQr(codes[0].rawValue);
          stopCamera();
          fallback.hidden = true;
          documentIdInput.value = documentId;
          verifyDocument(documentId);
          return;
        }
      } catch (error) {
        stopCamera();
        showQrFallback('QR scanning could not continue. Check camera permission or use the demo scan button.');
        return;
      }
    }
    scanFrame = window.requestAnimationFrame(() => scanVideoFrame(detector));
  }

  async function startQrScan() {
    if (scannerStarting || cameraStream || scanning) return;
    fallback.hidden = true;

    if (!('BarcodeDetector' in window) || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showQrFallback('');
      return;
    }

    scannerStarting = true;
    let detector;
    try {
      detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      cameraStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' } },
      });
      scannerStarting = false;
      video.srcObject = cameraStream;
      scanner.hidden = false;
      scannerMessage.textContent = 'Point the camera at the document QR code.';
      await video.play();
      scanning = true;
      scanFrame = window.requestAnimationFrame(() => scanVideoFrame(detector));
    } catch (error) {
      scannerStarting = false;
      stopCamera();
      showQrFallback('Camera access is unavailable or was denied. Allow camera access, or use the demo scan button.');
    }
  }

  async function checkFileHash(file) {
    if (!file) return;
    if (!officialHash) {
      hashResult.textContent = 'Verify a Document ID first. The file is compared with that record’s official fingerprint.';
      hashResult.className = 'hash-result hash-neutral';
      return;
    }
    if (!window.crypto || !window.crypto.subtle) {
      hashResult.textContent = 'SHA-256 checking is unavailable in this browser context. Open this page on localhost or HTTPS and try again.';
      hashResult.className = 'hash-result hash-error';
      return;
    }

    hashResult.textContent = 'Calculating SHA-256 fingerprint…';
    hashResult.className = 'hash-result hash-neutral';
    try {
      const fileBytes = await file.arrayBuffer();
      const digest = await window.crypto.subtle.digest('SHA-256', fileBytes);
      const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
      if (fingerprint === officialHash) {
        hashResult.textContent = '100% Authentic File — SHA-256 fingerprint matches the official record. Zero edits detected.';
        hashResult.className = 'hash-result hash-match';
      } else {
        hashResult.textContent = 'TAMPERED / FORGED FILE — This file does NOT match the official record for this Document ID (even a 1-character edit breaks the hash).';
        hashResult.className = 'hash-result hash-mismatch';
      }
    } catch (error) {
      hashResult.textContent = 'The selected file could not be read for SHA-256 checking. Select the file again and retry.';
      hashResult.className = 'hash-result hash-error';
    }
  }

  verifyForm.addEventListener('submit', (event) => {
    event.preventDefault();
    verifyDocument(documentIdInput.value);
  });

  scanButton.addEventListener('click', startQrScan);
  document.querySelector('#stop-qr-button').addEventListener('click', stopCamera);
  simulateButton.addEventListener('click', () => {
    stopCamera();
    fallback.hidden = true;
    documentIdInput.value = 'FARD-DEMO-VALID';
    verifyDocument(documentIdInput.value);
  });
  hashInput.addEventListener('change', () => checkFileHash(hashInput.files[0]));
  document.querySelector('#download-demo-button').addEventListener('click', () => {
    const sample = new Blob([demoFileContents], { type: 'text/plain;charset=utf-8' });
    const downloadUrl = URL.createObjectURL(sample);
    const downloadLink = document.createElement('a');
    downloadLink.href = downloadUrl;
    downloadLink.download = 'genuine-demo-fard.txt';
    downloadLink.click();
    window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
  });
  window.addEventListener('pagehide', stopCamera);

  const initialDocumentId = new URLSearchParams(window.location.search).get('id');
  if (initialDocumentId) {
    documentIdInput.value = initialDocumentId;
    verifyDocument(initialDocumentId);
  }
}
