const assert = require('node:assert/strict');
const test = require('node:test');
const invoice = require('../lib/invoice');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function billedOrder(id, items, coupon = '') {
  const { subtotal, discount, tax, total } = pricing.computeTotals(items, coupon);
  return { id, status: 'completed', items, coupon, subtotal, discount, tax, total };
}

test('invoice matches the billed total and GST for a capped coupon on an HSN-only order line', () => {
  // Finalized amounts from checkout, with the same item shape saved by the order route.
  const order = {
    id: 2001,
    items: [{ id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', price: 2000, qty: 1 }],
    coupon: 'SAVE10',
    subtotal: 2000,
    discount: 150,
    tax: 92.50,
    total: 1942.50
  };

  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(figures.total, order.total);
  assert.equal(figures.discount, order.discount);
  assert.equal(figures.tax, order.tax);
  assert.equal(figures.cgst, 46.25);
  assert.equal(figures.sgst, 46.25);
  assert.deepEqual(figures.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [
    [5, 92.50]
  ]);
  const html = invoice.render(order);
  assert.match(html, /Taxable Amount/);
  assert.match(html, /₹1850\.00<\/td><td class="r">5%<\/td><td class="r">₹92\.50<\/td>/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice and checkout agree on an undiscounted line at the default GST rate', () => {
  const order = billedOrder(1, [{ name: 'Unclassified item', price: 100, qty: 1 }]);
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.total, 118);
  assert.equal(figures.total, 118);
  assert.equal(figures.tax, 18);
  assert.equal(figures.cgst, 9);
  assert.equal(figures.sgst, 9);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice and checkout apply the same GST rates across HSN slabs', () => {
  const items = [
    { name: 'Rice', hsn: '1006', price: 100, qty: 1 },
    { name: 'Butter', hsn: '0405', price: 50, qty: 2 },
    { name: 'Tea', hsn: '0902', price: 100, qty: 1 }
  ];
  const billed = pricing.computeTotals(items, '');
  const figures = invoice.computeInvoiceFigures({ items });

  assert.deepEqual(billed.lines.map(({ gstPercent, tax }) => [gstPercent, tax]), [
    [5, 5], [12, 12], [18, 18]
  ]);
  assert.equal(billed.tax, 35);
  assert.equal(billed.total, 335);
  assert.deepEqual(figures.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [
    [5, 5], [12, 12], [18, 18]
  ]);
  assert.equal(figures.tax, 35);
  assert.equal(figures.cgst, 17.50);
  assert.equal(figures.sgst, 17.50);
  assert.equal(figures.total, 335);
});

test('a flat coupon reduces billed and invoice GST proportionally across lines', () => {
  const order = billedOrder(2, [
    { name: 'Rice', price: 200, qty: 1, gstRate: 5 },
    { name: 'Butter', price: 100, qty: 1, gstRate: 12 }
  ], 'FLAT50');
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.discount, 50);
  assert.equal(order.tax, 18.33);
  assert.equal(order.total, 268.33);
  assert.equal(figures.discount, 50);
  assert.deepEqual(figures.rows.map(row => row.lineTax), [8.33, 10]);
  assert.equal(figures.tax, 18.33);
  assert.equal(figures.total, 268.33);
});

test('invoice applies the SAVE10 cap before calculating GST at an explicit percentage rate', () => {
  const order = billedOrder(3, [{ name: 'Tea', price: 1000, qty: 2, gstRate: 18 }], 'SAVE10');
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.discount, 150);
  assert.equal(order.tax, 333);
  assert.equal(order.total, 2183);
  assert.equal(figures.discount, 150);
  assert.equal(figures.tax, 333);
  assert.equal(figures.total, 2183);
});

test('invoice and checkout interpret decimal and zero GST rates alike', () => {
  const items = [
    { name: 'Decimal rate', price: 100, qty: 1, gstRate: 0.05 },
    { name: 'Zero rate', price: 100, qty: 1, gstRate: 0 }
  ];
  const billed = pricing.computeTotals(items, '');
  const figures = invoice.computeInvoiceFigures({ items });

  assert.deepEqual(billed.lines.map(line => line.tax), [5, 0]);
  assert.deepEqual(figures.rows.map(row => row.lineTax), [5, 0]);
  assert.equal(figures.tax, 5);
  assert.equal(figures.cgst, 2.50);
  assert.equal(figures.sgst, 2.50);
});

test('printable invoice displays the billed line rate, GST, and total', () => {
  const order = billedOrder(4, [{ name: 'Rice', hsn: '1006', price: 100, qty: 1 }]);
  const html = invoice.render(order);

  assert.match(html, /<td class="r">5%<\/td><td class="r">₹5\.00<\/td>/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹5\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹105\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('reconciliation matches both GST and total for an uncapped SAVE10 order', () => {
  const order = billedOrder(5, [{ name: 'Tea', price: 1000, qty: 1, gstRate: 18 }], 'SAVE10');
  const report = reports.getGstReconciliation({ orders: [order] });
  const [row] = report.rows;

  assert.equal(row.ledgerTotal, 1062);
  assert.equal(row.invoiceTotal, 1062);
  assert.equal(row.ledgerTax, 162);
  assert.equal(row.invoiceTax, 162);
  assert.equal(row.matched, true);
  assert.equal(report.mismatchCount, 0);
  assert.equal(report.totalDelta, 0);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('reconciliation skips cancelled orders and sums absolute total differences', () => {
  const over = {
    ...billedOrder(6, [{ name: 'Unclassified item', price: 100, qty: 1 }]),
    tax: 5,
    total: 105
  };
  const under = {
    ...billedOrder(7, [{ name: 'Tea', price: 2000, qty: 1 }], 'SAVE10'),
    discount: 100,
    tax: 342,
    total: 2242
  };
  const cancelled = { ...over, id: 8, status: 'cancelled' };
  const matched = billedOrder(9, [{ name: 'Tea', price: 100, qty: 1 }]);

  const report = reports.getGstReconciliation({ orders: [over, under, cancelled, matched] });

  assert.equal(report.totalChecked, 3);
  assert.equal(report.mismatchCount, 2);
  assert.equal(report.totalDelta, 72);
  assert.deepEqual(report.rows.map(({ orderId, delta, matched }) => [orderId, delta, matched]), [
    [6, 13, false], [7, -59, false], [9, 0, true]
  ]);
  assert.match(invoice.render(over), /Invoice computed total \(₹118\.00\) differs from Order Ledger recorded total \(₹105\.00\) by \+₹13\.00/);
});

test('invoice warns when saved GST differs even if reconciliation finds the same total', () => {
  const order = {
    ...billedOrder(10, [{ name: 'Tea', price: 1000, qty: 1 }], 'SAVE10'),
    discount: 118,
    tax: 180
  };
  const report = reports.getGstReconciliation({ orders: [order] });
  const [row] = report.rows;

  assert.equal(row.ledgerTax, 180);
  assert.equal(row.invoiceTax, 162);
  assert.equal(row.matched, false);
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.totalDelta, 0);
  const html = invoice.render(order);
  assert.match(html, /Accountant Reconciliation Notice/);
  assert.match(html, /Invoice computed GST \(₹162\.00\) differs from Order Ledger recorded GST \(₹180\.00\) by -₹18\.00/);
  assert.doesNotMatch(html, /Invoice computed total/);
});

test('invoice explains line taxable rounding while preserving the amounts billed at checkout', () => {
  const order = billedOrder(11, [
    { name: 'Rice', hsn: '1006', price: 500.05, qty: 1 },
    { name: 'Butter', hsn: '0405', price: 500.05, qty: 1 }
  ], 'SAVE10');
  const figures = invoice.computeInvoiceFigures(order);
  const html = invoice.render(order);

  assert.deepEqual(figures.rows.map(row => row.taxable), [450.04, 450.04]);
  assert.equal(figures.tax, 76.50);
  assert.equal(figures.total, 976.59);
  assert.match(html, /Taxable subtotal includes a \+₹0\.01 line rounding adjustment/);
});

test('invoice warns when a nonzero computed order lacks a saved total', () => {
  const order = billedOrder(12, [{ name: 'Tea', price: 100, qty: 1 }]);
  delete order.total;

  assert.match(invoice.render(order), /Order Ledger total is missing/);
});
