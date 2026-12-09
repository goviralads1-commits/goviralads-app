const PDFDocument = require('pdfkit');
const BillingConfig = require('../models/BillingConfig');
const Settings = require('../models/Settings');

// Helper: Get agency settings with fallback
async function getAgencyBranding() {
  try {
    const settings = await Settings.getSettings();
    return {
      agencyName: settings.agencyName || '',
      agencyAddress: settings.agencyAddress || '',
      supportEmail: settings.supportEmail || '',
      gstNumber: settings.gstNumber || '',
      logoUrl: settings.logoUrl || '',
      phoneNumber: settings.phoneNumber || '',
    };
  } catch (err) {
    // Fallback if Settings model fails
    return {
      agencyName: '',
      agencyAddress: '',
      supportEmail: '',
      gstNumber: '',
      logoUrl: '',
      phoneNumber: '',
    };
  }
}

/**
 * Generate Invoice PDF
 * @param {Object} invoice - Invoice document with populated fields
 * @returns {Buffer} PDF buffer
 */
async function generateInvoicePDF(invoice) {
  // New documents use only issuance snapshots. Do not re-render historical ones
  // under new rules or fill an intentionally empty GSTIN from live settings.
  const frozen = invoice.billingVersion === 1;
  const config = frozen ? { currencySymbol: invoice.currencySymbol } : await BillingConfig.getConfig();
  const agencyBranding = frozen ? {} : await getAgencyBranding();
  
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const buffers = [];
      
      doc.on('data', buffers.push.bind(buffers));
      doc.on('end', () => resolve(Buffer.concat(buffers)));
      doc.on('error', reject);

      // Use snapshot if available, fallback to config
      const companySnapshot = invoice.billingSnapshot || {};
      const clientSnapshot = invoice.clientBillingSnapshot || {};
      const taxDetails = invoice.taxDetails || {};
      const isGstInvoice = taxDetails.isGstInvoice || false;
      
      // Header
      const headerText = isGstInvoice ? 'TAX INVOICE' : 'INVOICE';
      doc.fontSize(24).font('Helvetica-Bold').text(headerText, { align: 'center' });
      doc.moveDown(0.5);

      // Company Details (Priority: agencyBranding > snapshot > config)
      const companyName = agencyBranding.agencyName || companySnapshot.companyName || config.companyName || 'Company Name';
      const companyAddress = agencyBranding.agencyAddress || companySnapshot.companyAddress || config.companyAddress || '';
      const companyEmail = agencyBranding.supportEmail || companySnapshot.companyEmail || config.companyEmail || '';
      const companyPhone = agencyBranding.phoneNumber || companySnapshot.companyPhone || config.companyPhone || '';
      const companyGST = agencyBranding.gstNumber || companySnapshot.companyGST || config.companyGST || '';
      const companyState = companySnapshot.companyState || config.companyState || '';
      const companyPAN = companySnapshot.companyPAN || config.companyPAN || '';
      
      doc.fontSize(12).font('Helvetica-Bold').text(companyName);
      doc.fontSize(10).font('Helvetica');
      if (companyAddress) doc.text(companyAddress);
      if (companyState) doc.text(`State: ${companyState}`);
      if (companyEmail) doc.text(`Email: ${companyEmail}`);
      if (companyPhone) doc.text(`Phone: ${companyPhone}`);
      if (companyGST) doc.text(`GSTIN: ${companyGST}`);
      if (companyPAN) doc.text(`PAN: ${companyPAN}`);
      doc.moveDown();

      // Divider
      doc.strokeColor('#e2e8f0').lineWidth(1)
        .moveTo(50, doc.y).lineTo(545, doc.y).stroke();
      doc.moveDown();

      // Invoice Details
      const invoiceDate = new Date(invoice.createdAt).toLocaleDateString('en-IN', {
        day: '2-digit', month: 'short', year: 'numeric'
      });
      
      doc.fontSize(11).font('Helvetica-Bold').text('Invoice Details', { underline: true });
      doc.moveDown(0.3);
      doc.fontSize(10).font('Helvetica');
      doc.text(`Invoice Number: ${invoice.invoiceNumber}`);
      doc.text(`Date: ${invoiceDate}`);
      doc.text(`Status: ${invoice.status}`);
      doc.text(`Type: ${isGstInvoice ? 'GST Invoice' : 'Non-GST Invoice'}`);
      if (frozen) {
        doc.text(`Payment Method: ${invoice.paymentMethod}`);
        doc.text(`Payment Reference: ${invoice.paymentReference || 'Not recorded'}`);
        doc.text(`Recorded Payment: ${invoice.currencyCode} ${invoice.paidAmount.toFixed(2)}`);
      }
      doc.moveDown();

      // Bill To (use snapshot if available, fallback to live data)
      const client = frozen ? null : invoice.clientId;
      const billing = client?.billing || {};
      const profile = client?.profile || {};
      
      // Prefer snapshot, fallback to live data
      const clientName = clientSnapshot.name || billing.name || profile.name || client?.identifier || 'Client';
      const clientEmail = clientSnapshot.email || billing.email || client?.identifier || 'N/A';
      const clientPhone = clientSnapshot.phone || billing.phone || profile.phone || '';
      const clientCompany = clientSnapshot.companyName || billing.companyName || profile.company || '';
      const clientGST = clientSnapshot.gstNumber || billing.gstNumber || '';
      
      // Build address from snapshot or live data
      let clientAddress = '';
      if (clientSnapshot.address || clientSnapshot.city || clientSnapshot.state) {
        clientAddress = [clientSnapshot.address, clientSnapshot.city, clientSnapshot.state, clientSnapshot.pincode, clientSnapshot.country]
          .filter(Boolean).join(', ');
      } else {
        clientAddress = [billing.address, billing.city, billing.state, billing.pincode, billing.country]
          .filter(Boolean).join(', ');
      }
      
      doc.fontSize(11).font('Helvetica-Bold').text('Bill To', { underline: true });
      doc.moveDown(0.3);
      doc.fontSize(10).font('Helvetica');
      if (clientCompany) doc.text(clientCompany);
      doc.text(clientName);
      doc.text(`Email: ${clientEmail}`);
      if (clientPhone) doc.text(`Phone: ${clientPhone}`);
      if (clientAddress) doc.text(clientAddress);
      if (clientGST) doc.text(`GSTIN: ${clientGST}`);
      doc.moveDown();

      // Divider
      doc.strokeColor('#e2e8f0').lineWidth(1)
        .moveTo(50, doc.y).lineTo(545, doc.y).stroke();
      doc.moveDown();

      // Check invoice type for different table layout
      const isOrderInvoice = invoice.invoiceType === 'ORDER' && invoice.items && invoice.items.length > 0;
      const isSubscriptionInvoice = invoice.invoiceType === 'SUBSCRIPTION';
      
      const tableTop = doc.y;
      let rowY = tableTop;
      const currencySymbol = config.currencySymbol || '₹';
      
      if (isOrderInvoice) {
        // ORDER INVOICE - Show items table
        const tableHeaders = ['Item', 'Qty', 'Unit Price', 'Total'];
        const colWidths = [250, 50, 95, 100];
        let xPos = 50;

        // Table Header
        doc.fillColor('#6366f1').rect(50, tableTop, 495, 25).fill();
        doc.fillColor('#ffffff').fontSize(10).font('Helvetica-Bold');
        xPos = 50;
        tableHeaders.forEach((header, i) => {
          doc.text(header, xPos + 5, tableTop + 7, { width: colWidths[i] - 10 });
          xPos += colWidths[i];
        });

        // Table Rows
        rowY = tableTop + 25;
        const rowHeight = 28;
        
        invoice.items.forEach((item, idx) => {
          const bgColor = idx % 2 === 0 ? '#f8fafc' : '#ffffff';
          doc.fillColor(bgColor).rect(50, rowY, 495, rowHeight).fill();
          doc.fillColor('#0f172a').fontSize(10).font('Helvetica');
          xPos = 50;
          
          const rowData = [
            item.planTitle || 'Service',
            String(item.quantity || 1),
            `${currencySymbol}${(item.unitPrice || 0).toLocaleString()}`,
            `${currencySymbol}${(item.totalPrice || 0).toLocaleString()}`
          ];
          rowData.forEach((data, i) => {
            doc.text(data, xPos + 5, rowY + 8, { width: colWidths[i] - 10 });
            xPos += colWidths[i];
          });
          rowY += rowHeight;
        });
      } else if (isSubscriptionInvoice) {
        // SUBSCRIPTION INVOICE - Credit plan purchase
        const tableHeaders = ['Description', 'Credits', 'Payment Method', 'Reference', 'Amount'];
        const colWidths = [170, 70, 80, 110, 65];
        let xPos = 50;

        // Table Header
        doc.fillColor('#6366f1').rect(50, tableTop, 495, 25).fill();
        doc.fillColor('#ffffff').fontSize(10).font('Helvetica-Bold');
        xPos = 50;
        tableHeaders.forEach((header, i) => {
          doc.text(header, xPos + 5, tableTop + 7, { width: colWidths[i] - 10 });
          xPos += colWidths[i];
        });

        // Table Row
        rowY = tableTop + 25;
        doc.fillColor('#f8fafc').rect(50, rowY, 495, 30).fill();
        doc.fillColor('#0f172a').fontSize(10).font('Helvetica');
        xPos = 50;
        const subRequest = invoice.subscriptionRequestId;
        const planName = subRequest?.planName || 'Credit Plan';
        const totalCredits = subRequest?.totalCredits || 0;
        const rowData = [
          `Credit Plan \u2014 ${planName}`,
          `${totalCredits.toLocaleString()} credits`,
          invoice.paymentMethod || 'Online Transfer',
          invoice.paymentReference || '-',
          `${currencySymbol}${invoice.amount.toLocaleString()}`
        ];
        rowData.forEach((data, i) => {
          doc.text(data, xPos + 5, rowY + 10, { width: colWidths[i] - 10 });
          xPos += colWidths[i];
        });
        rowY += 30;
      } else {
        // RECHARGE INVOICE - Single row table
        const tableHeaders = ['Description', 'Payment Method', 'Reference', 'Amount'];
        const colWidths = [200, 100, 130, 65];
        let xPos = 50;

        // Table Header
        doc.fillColor('#6366f1').rect(50, tableTop, 495, 25).fill();
        doc.fillColor('#ffffff').fontSize(10).font('Helvetica-Bold');
        xPos = 50;
        tableHeaders.forEach((header, i) => {
          doc.text(header, xPos + 5, tableTop + 7, { width: colWidths[i] - 10 });
          xPos += colWidths[i];
        });

        // Table Row
        rowY = tableTop + 25;
        doc.fillColor('#f8fafc').rect(50, rowY, 495, 30).fill();
        doc.fillColor('#0f172a').fontSize(10).font('Helvetica');
        xPos = 50;
        const rowData = [
          'Wallet Recharge',
          invoice.paymentMethod || 'Online Transfer',
          invoice.paymentReference || '-',
          `${currencySymbol}${invoice.amount.toLocaleString()}`
        ];
        rowData.forEach((data, i) => {
          doc.text(data, xPos + 5, rowY + 10, { width: colWidths[i] - 10 });
          xPos += colWidths[i];
        });
        rowY += 30;
      }

      doc.moveDown(3);

      // Totals Section
      doc.y = rowY + 15;
      const totalsStartX = 350;
      const totalsWidth = 195;
      
      // Subtotal
      doc.fontSize(10).font('Helvetica').fillColor('#0f172a');
      doc.text(`Subtotal:`, totalsStartX, doc.y);
      doc.text(`${currencySymbol}${invoice.amount.toLocaleString()}`, totalsStartX + 100, doc.y - 12, { align: 'right', width: totalsWidth - 100 });
      doc.moveDown(0.5);
      
      // GST Breakdown (only if GST invoice)
      if (isGstInvoice && (invoice.taxAmount > 0)) {
        if (taxDetails.cgst > 0 || taxDetails.sgst > 0) {
          // Intra-state: CGST + SGST
          const halfPercent = (taxDetails.taxPercentage || 0) / 2;
          doc.text(`CGST (${halfPercent}%):`, totalsStartX, doc.y);
          doc.text(`${currencySymbol}${taxDetails.cgst.toLocaleString()}`, totalsStartX + 100, doc.y - 12, { align: 'right', width: totalsWidth - 100 });
          doc.moveDown(0.5);
          doc.text(`SGST (${halfPercent}%):`, totalsStartX, doc.y);
          doc.text(`${currencySymbol}${taxDetails.sgst.toLocaleString()}`, totalsStartX + 100, doc.y - 12, { align: 'right', width: totalsWidth - 100 });
          doc.moveDown(0.5);
        } else if (taxDetails.igst > 0) {
          // Inter-state: IGST
          doc.text(`IGST (${taxDetails.taxPercentage || 0}%):`, totalsStartX, doc.y);
          doc.text(`${currencySymbol}${taxDetails.igst.toLocaleString()}`, totalsStartX + 100, doc.y - 12, { align: 'right', width: totalsWidth - 100 });
          doc.moveDown(0.5);
        }
      }
      
      // Divider before total
      doc.strokeColor('#e2e8f0').lineWidth(1)
        .moveTo(totalsStartX, doc.y).lineTo(545, doc.y).stroke();
      doc.moveDown(0.5);
      
      // Grand Total
      const totalAmount = frozen ? (invoice.totalAmount ?? invoice.amount) : (invoice.totalAmount || invoice.amount);
      doc.fontSize(12).font('Helvetica-Bold');
      doc.text(`Grand Total:`, totalsStartX, doc.y);
      doc.text(`${currencySymbol}${totalAmount.toLocaleString()}`, totalsStartX + 100, doc.y - 14, { align: 'right', width: totalsWidth - 100 });
      
      doc.moveDown(2);

      // Notes
      if (invoice.notes) {
        doc.fontSize(10).font('Helvetica-Bold').fillColor('#0f172a').text('Notes:', 50);
        doc.font('Helvetica').text(invoice.notes);
      }

      // Footer
      doc.fontSize(9).fillColor('#64748b')
        .text('This is a computer-generated invoice.', 50, 750, { align: 'center' });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Generate Receipt PDF
 * @param {Object} receipt - Receipt document with populated fields
 * @returns {Buffer} PDF buffer
 */
async function generateReceiptPDF(receipt) {
  const config = await BillingConfig.getConfig();
  const agencyBranding = await getAgencyBranding();
  
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const buffers = [];
      
      doc.on('data', buffers.push.bind(buffers));
      doc.on('end', () => resolve(Buffer.concat(buffers)));
      doc.on('error', reject);

      // Header
      doc.fontSize(24).font('Helvetica-Bold').text('SERVICE RECEIPT', { align: 'center' });
      doc.fontSize(10).fillColor('#64748b').text(receipt.billingVersion === 1 ? 'Paid via Credits' : 'Paid via Wallet Credits', { align: 'center' });
      doc.moveDown();

      // Company Details (Priority: agencyBranding > config)
      const companyName = agencyBranding.agencyName || config.companyName || 'Company Name';
      const companyAddress = agencyBranding.agencyAddress || config.companyAddress || '';
      const companyEmail = agencyBranding.supportEmail || config.companyEmail || '';
      const companyPhone = agencyBranding.phoneNumber || config.companyPhone || '';
      
      doc.fillColor('#0f172a');
      doc.fontSize(12).font('Helvetica-Bold').text(companyName);
      doc.fontSize(10).font('Helvetica');
      if (companyAddress) doc.text(companyAddress);
      if (companyEmail) doc.text(`Email: ${companyEmail}`);
      if (companyPhone) doc.text(`Phone: ${companyPhone}`);
      doc.moveDown();

      // Divider
      doc.strokeColor('#e2e8f0').lineWidth(1)
        .moveTo(50, doc.y).lineTo(545, doc.y).stroke();
      doc.moveDown();

      // Receipt Details
      const receiptDate = new Date(receipt.createdAt).toLocaleDateString('en-IN', {
        day: '2-digit', month: 'short', year: 'numeric'
      });
      
      doc.fontSize(11).font('Helvetica-Bold').text('Receipt Details', { underline: true });
      doc.moveDown(0.3);
      doc.fontSize(10).font('Helvetica');
      doc.text(`Receipt Number: ${receipt.receiptNumber}`);
      doc.text(`Date: ${receiptDate}`);
      doc.text(`Status: ${receipt.status}`);
      doc.moveDown();

      // Client Details (use billing if available)
      const client = receipt.clientId;
      const billing = client?.billing || {};
      const profile = client?.profile || {};
      const clientName = billing.name || profile.name || client?.identifier || 'Client';
      const clientEmail = billing.email || client?.identifier || 'N/A';
      
      doc.fontSize(11).font('Helvetica-Bold').text('Client', { underline: true });
      doc.moveDown(0.3);
      doc.fontSize(10).font('Helvetica');
      doc.text(clientName);
      doc.text(`Email: ${clientEmail}`);
      doc.moveDown();

      // Divider
      doc.strokeColor('#e2e8f0').lineWidth(1)
        .moveTo(50, doc.y).lineTo(545, doc.y).stroke();
      doc.moveDown();

      // Service Details Table
      const tableTop = doc.y;
      const tableHeaders = ['Service Description', 'Credits Used'];
      const colWidths = [395, 100];
      let xPos = 50;

      // Table Header
      doc.fillColor('#10b981').rect(50, tableTop, 495, 25).fill();
      doc.fillColor('#ffffff').fontSize(10).font('Helvetica-Bold');
      xPos = 50;
      tableHeaders.forEach((header, i) => {
        doc.text(header, xPos + 5, tableTop + 7, { width: colWidths[i] - 10 });
        xPos += colWidths[i];
      });

      // Table Row
      const rowY = tableTop + 25;
      doc.fillColor('#f0fdf4').rect(50, rowY, 495, 30).fill();
      doc.fillColor('#0f172a').fontSize(10).font('Helvetica');
      xPos = 50;
      const rowData = [
        receipt.taskTitle || receipt.taskId?.title || 'Task Service',
        `${receipt.creditsUsed} credits`
      ];
      rowData.forEach((data, i) => {
        doc.text(data, xPos + 5, rowY + 10, { width: colWidths[i] - 10 });
        xPos += colWidths[i];
      });

      doc.moveDown(3);

      // Total
      doc.y = rowY + 50;
      doc.strokeColor('#e2e8f0').lineWidth(1)
        .moveTo(350, doc.y).lineTo(545, doc.y).stroke();
      doc.moveDown(0.5);
      
      doc.fontSize(12).font('Helvetica-Bold')
        .text(`Total Credits Used: ${receipt.creditsUsed}`, 350, doc.y, { align: 'right' });
      
      doc.moveDown(2);

      // Referenced Invoices
      if (receipt.rechargeInvoiceIds && receipt.rechargeInvoiceIds.length > 0) {
        doc.fontSize(10).font('Helvetica-Bold').text('Credits sourced from invoices:', 50);
        doc.font('Helvetica');
        receipt.rechargeInvoiceIds.forEach(inv => {
          if (inv.invoiceNumber) {
            doc.text(`• ${inv.invoiceNumber} - ${config.currencySymbol || '₹'}${inv.amount}`);
          }
        });
      }

      // Footer
      if (receipt.billingVersion === 1) {
        doc.fontSize(9).fillColor('#64748b')
          .text('This receipt records credit consumption, not a new cash payment.', 50, 720, { align: 'center' });
        doc.text('It does not determine GST treatment or replace any legally required tax document.', { align: 'center' });
      } else {
        doc.fontSize(9).fillColor('#64748b')
          .text('This receipt confirms payment via wallet credits. No additional tax invoice required.', 50, 720, { align: 'center' });
        doc.text('Credits were previously invoiced during wallet recharge.', { align: 'center' });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  generateInvoicePDF,
  generateReceiptPDF,
};
