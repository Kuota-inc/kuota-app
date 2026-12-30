// Pruebas unitarias de la pantalla "Anotar gasto" (Node native TS test runner):
//   1. Evaluación de expresiones izquierda-a-derecha en céntimos enteros (BigInt racional, redondeo único).
//   2. Formateo es-PE desde céntimos enteros (S/ 1,250.50) y reglas de teclado PEN.
//   3. Entrada mixta ("3", "3 cafés", "café 3") y pegado con formato ("S/ 12,50", "3 cafés con leche").
//   4. Sugerencia local de categoría (< 300 ms, sin red, normalización, empates, aprendizaje 3x).
//   5. Persistencia de borrador 24 h (reemplazo, expiración) y contador de orden (regla de las 3 veces).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  answerOrderQuestion,
  applyKeypadKey,
  clearExpenseDraft,
  currencyConfig,
  DIV_BY_ZERO_MESSAGE,
  DRAFT_TTL_MS,
  evaluateExpenseExpression,
  formatExpenseDateLabel,
  formatPenFromCents,
  getLimaDateString,
  getPendingNumberFromDescription,
  loadCategoryLearning,
  loadExpenseDraft,
  loadExpenseOrderPref,
  MAX_AMOUNT_NOTICE,
  normalizeExpenseText,
  parsePastedDescription,
  recordAmountFirstSave,
  recordCategoryLearning,
  sanitizeExpenseTags,
  saveExpenseDraft,
  suggestCategoryLocal,
  type KeypadKey
} from '../src/lib/expenseCapture.ts';

function installMockLocalStorage() {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      get length() {
        return store.size;
      }
    }
  });
  return store;
}

describe('Anotar gasto · Expresiones en céntimos enteros y formateo es-PE', () => {
  test('formatea céntimos enteros en soles peruanos sin usar float', () => {
    assert.equal(currencyConfig.code, 'PEN');
    assert.equal(currencyConfig.decimals, 2);
    assert.equal(currencyConfig.showDecimalKey, true);

    assert.equal(formatPenFromCents(0), 'S/ 0.00');
    assert.equal(formatPenFromCents(9), 'S/ 0.09');
    assert.equal(formatPenFromCents(10), 'S/ 0.10');
    assert.equal(formatPenFromCents(850), 'S/ 8.50');
    assert.equal(formatPenFromCents(125050), 'S/ 1,250.50');
    assert.equal(formatPenFromCents(125050, { withSymbol: false }), '1,250.50');
    assert.equal(formatPenFromCents(999_999_999), 'S/ 9,999,999.99');
  });

  test('evalúa suma, resta, multiplicación y división izquierda-a-derecha con redondeo único', () => {
    const sum = evaluateExpenseExpression('12.50+8.50');
    assert.equal(sum.status, 'ok');
    assert.equal(sum.cents, 2100);
    assert.equal(sum.formattedExpression, '12.50 + 8.50');
    assert.equal(sum.formattedResult, '21.00');

    // Izquierda a derecha sin precedencia: (10 + 5) * 2 = 30.00 (no 20.00)
    const ltr = evaluateExpenseExpression('10+5*2');
    assert.equal(ltr.status, 'ok');
    assert.equal(ltr.cents, 3000);

    // División exacta para partir cuenta
    const split = evaluateExpenseExpression('45/3');
    assert.equal(split.status, 'ok');
    assert.equal(split.cents, 1500);
    assert.equal(split.formattedExpression, '45 ÷ 3');
    assert.equal(split.formattedResult, '15.00');

    // Redondeo único al final: (10 / 3) * 3 = 10.00 exacto, no 9.99
    const exactRoundOnce = evaluateExpenseExpression('10/3*3');
    assert.equal(exactRoundOnce.status, 'ok');
    assert.equal(exactRoundOnce.cents, 1000);

    // Redondeo half-up al final
    assert.equal(evaluateExpenseExpression('10/3').cents, 333);
    assert.equal(evaluateExpenseExpression('20/3').cents, 667);

    // Punto decimal colgante ("8.") se interpreta como 8.00
    assert.equal(evaluateExpenseExpression('8.').cents, 800);
  });

  test('maneja división entre cero, montos negativos y tope máximo sin NaN ni Infinity', () => {
    const divZero = evaluateExpenseExpression('45/0');
    assert.equal(divZero.status, 'div_by_zero');
    assert.equal(divZero.cents, null);
    assert.equal(divZero.errorMessage, DIV_BY_ZERO_MESSAGE);

    const neg = evaluateExpenseExpression('5-12');
    assert.equal(neg.status, 'negative');
    assert.equal(neg.cents, null);

    const over = evaluateExpenseExpression('9999999.99+1');
    assert.equal(over.status, 'overflow');
    assert.equal(over.cents, null);
    assert.equal(over.errorMessage, MAX_AMOUNT_NOTICE);
  });

  test('teclado numérico ignora tercer decimal, bloquea doble punto y aplica tope máximo', () => {
    let expr = '';
    const keys: KeypadKey[] = ['1', '2', '.', '3', '4', '5'];
    for (const k of keys) {
      expr = applyKeypadKey(expr, k).nextExpr;
    }
    // Tercer decimal ('5') ignorado
    assert.equal(expr, '12.34');

    // Segundo punto decimal ignorado
    const dupDot = applyKeypadKey(expr, '.');
    assert.equal(dupDot.rejected, true);
    assert.equal(dupDot.nextExpr, '12.34');

    // Tope de dígitos enteros (7 enteros = S/ 9,999,999.99)
    let big = '';
    for (let i = 0; i < 7; i++) {
      const r = applyKeypadKey(big, '9');
      assert.equal(r.rejected, false);
      big = r.nextExpr;
    }
    assert.equal(big, '9999999');

    const blocked = applyKeypadKey(big, '9');
    assert.equal(blocked.rejected, true);
    assert.equal(blocked.notice, MAX_AMOUNT_NOTICE);
    assert.equal(blocked.nextExpr, '9999999');

    // Aún permite decimales hasta .99
    let withDec = applyKeypadKey(big, '.').nextExpr;
    withDec = applyKeypadKey(withDec, '9').nextExpr;
    withDec = applyKeypadKey(withDec, '9').nextExpr;
    assert.equal(withDec, '9999999.99');
    assert.equal(evaluateExpenseExpression(withDec).cents, 999_999_999);
  });
});

describe('Anotar gasto · Entrada mixta y pegado', () => {
  test('regla de número pendiente: "3" es pendiente, "3 cafés" y "café 3" son descripción', () => {
    const pending = getPendingNumberFromDescription('3');
    assert.deepEqual(pending, { raw: '3', cents: 300 });

    assert.equal(getPendingNumberFromDescription('3 '), null);
    assert.equal(getPendingNumberFromDescription('3 cafés'), null);
    assert.equal(getPendingNumberFromDescription('tres cafés'), null);
    assert.equal(getPendingNumberFromDescription('3 cafés con leche'), null);
    assert.equal(getPendingNumberFromDescription('café 3'), null);
    assert.equal(getPendingNumberFromDescription('-3'), null);
  });

  test('pegado interpreta montos con formato y respeta texto con letras', () => {
    const penComma = parsePastedDescription('S/ 12,50');
    assert.deepEqual(penComma, { kind: 'amount', expr: '12.50', cents: 1250, overLimit: false });

    const penDot = parsePastedDescription('S/ 1,250.50');
    assert.deepEqual(penDot, { kind: 'amount', expr: '1250.50', cents: 125050, overLimit: false });

    const plainComma = parsePastedDescription('12,50');
    assert.deepEqual(plainComma, { kind: 'amount', expr: '12.50', cents: 1250, overLimit: false });

    const oneDec = parsePastedDescription('12.5');
    assert.deepEqual(oneDec, { kind: 'amount', expr: '12.5', cents: 1250, overLimit: false });

    const text = parsePastedDescription('3 cafés con leche');
    assert.deepEqual(text, { kind: 'text', text: '3 cafés con leche' });

    const bareInt = parsePastedDescription('3');
    assert.deepEqual(bareInt, { kind: 'text', text: '3' });

    const tooBig = parsePastedDescription('S/ 99,999,999.00');
    assert.equal(tooBig.kind, 'amount');
    if (tooBig.kind === 'amount') assert.equal(tooBig.overLimit, true);
  });
});

describe('Anotar gasto · Resolución local de categoría y aprendizaje 3x', () => {
  test('resuelve palabras en español de Perú con normalización y plurales en < 300 ms', () => {
    assert.equal(normalizeExpenseText('3 Cafés!'), '3 cafes');

    const start = performance.now();
    assert.equal(suggestCategoryLocal('3 cafés'), 'MERCADERIA');
    assert.equal(suggestCategoryLocal('Bolsas para pan'), 'MERCADERIA');
    assert.equal(suggestCategoryLocal('Recibo de luz Enel'), 'SERVICIOS');
    assert.equal(suggestCategoryLocal('Jornal del ayudante'), 'PERSONAL');
    assert.equal(suggestCategoryLocal('Alquiler del local'), 'ALQUILER');
    assert.equal(suggestCategoryLocal('Factura del proveedor'), 'PROVEEDOR');
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 300, `Sugerencia local tardó ${elapsedMs}ms (>= 300ms)`);
  });

  test('no adivina cuando no hay coincidencia o hay empate entre categorías', () => {
    assert.equal(suggestCategoryLocal('xyzqwerty'), null);
    // "pan" (MERCADERIA = 1) + "luz" (SERVICIOS = 1) => empate => null ("Sin categoría")
    assert.equal(suggestCategoryLocal('pan y luz'), null);
    // Solo dígitos => null
    assert.equal(suggestCategoryLocal('350'), null);
  });

  test('aprende después de 3 guardados del mismo término y prioriza esa categoría', () => {
    installMockLocalStorage();
    const mid = 'mer_test_learn';

    // "don pedro" no existe en tabla base
    assert.equal(suggestCategoryLocal('Don Pedro', { learned: loadCategoryLearning(mid) }), null);

    recordCategoryLearning(mid, 'Don Pedro', 'PROVEEDOR');
    recordCategoryLearning(mid, 'Don Pedro', 'PROVEEDOR');
    // Con 2 guardados aún no fuerza la sugerencia
    assert.equal(suggestCategoryLocal('Don Pedro', { learned: loadCategoryLearning(mid) }), null);

    // Al tercer guardado se vuelve la primera sugerencia local
    recordCategoryLearning(mid, 'Don Pedro', 'PROVEEDOR');
    assert.equal(suggestCategoryLocal('Don Pedro', { learned: loadCategoryLearning(mid) }), 'PROVEEDOR');
  });
});

describe('Anotar gasto · Borrador 24 h y regla de las tres veces', () => {
  test('guarda, reemplaza, recupera y expira borrador tras 24 horas', () => {
    installMockLocalStorage();
    const mid = 'mer_test_draft';
    const t0 = 1_700_000_000_000;

    // Hoja vacía no guarda borrador
    const empty = saveExpenseDraft(
      mid,
      {
        description: '',
        amountExpr: '',
        category: null,
        categoryManual: false,
        channel: 'CASH',
        activeField: 'description'
      },
      t0
    );
    assert.equal(empty.saved, false);
    assert.equal(loadExpenseDraft(mid, t0), null);

    // Guarda primer borrador con número pendiente "3"
    const first = saveExpenseDraft(
      mid,
      {
        description: '3',
        amountExpr: '',
        category: null,
        categoryManual: false,
        channel: 'YAPE',
        activeField: 'description'
      },
      t0
    );
    assert.equal(first.saved, true);
    assert.equal(first.replacedPrevious, false);

    // Reemplaza borrador existente e informa replacedPrevious: true
    const second = saveExpenseDraft(
      mid,
      {
        description: 'Café pasado',
        amountExpr: '8.50',
        category: 'MERCADERIA',
        categoryManual: true,
        channel: 'PLIN',
        activeField: 'amount'
      },
      t0 + 10_000
    );
    assert.equal(second.saved, true);
    assert.equal(second.replacedPrevious, true);

    const restored = loadExpenseDraft(mid, t0 + 60_000);
    assert.equal(restored?.description, 'Café pasado');
    assert.equal(restored?.amountExpr, '8.50');
    assert.equal(restored?.channel, 'PLIN');
    assert.equal(restored?.category, 'MERCADERIA');
    assert.equal(restored?.categoryManual, true);
    assert.deepEqual(restored?.tags, []);
    assert.equal(restored?.note, '');
    assert.equal(restored?.expenseDate, null);

    // Persiste etiquetas, nota y fecha alternativa dentro del borrador 24 h
    saveExpenseDraft(
      mid,
      {
        description: 'Harina',
        amountExpr: '45',
        category: 'MERCADERIA',
        categoryManual: false,
        channel: 'YAPE',
        tags: ['Mayorista', 'Urgente', 'mayorista'],
        note: 'Boleta B001-90',
        expenseDate: '2026-12-28',
        activeField: 'amount'
      },
      t0 + 20_000
    );
    const withExtras = loadExpenseDraft(mid, t0 + 70_000);
    assert.deepEqual(withExtras?.tags, ['Mayorista', 'Urgente']);
    assert.equal(withExtras?.note, 'Boleta B001-90');
    assert.equal(withExtras?.expenseDate, '2026-12-28');

    // Expira después de 24 h
    assert.equal(loadExpenseDraft(mid, t0 + 20_000 + DRAFT_TTL_MS + 1), null);

    clearExpenseDraft(mid);
    assert.equal(loadExpenseDraft(mid, t0), null);
  });

  test('normaliza etiquetas (máx 5, deduplicadas) y formatea fechas de gasto en zona Lima', () => {
    assert.deepEqual(
      sanitizeExpenseTags(['  Urgente ', 'urgente', 'Con   boleta', '', 'A', 'B', 'C', 'D', 'E']),
      ['Urgente', 'Con boleta', 'A', 'B', 'C']
    );
    const fixedNow = Date.UTC(2026, 11, 30, 15, 0, 0); // 2026-12-30 10:00 Lima
    assert.equal(getLimaDateString(0, fixedNow), '2026-12-30');
    assert.equal(getLimaDateString(-1, fixedNow), '2026-12-29');
    assert.equal(formatExpenseDateLabel('2026-12-30', fixedNow), 'Hoy');
    assert.equal(formatExpenseDateLabel('2026-12-29', fixedNow), 'Ayer');
    assert.ok(formatExpenseDateLabel('2026-12-20', fixedNow).includes('20'));
  });

  test('regla de las tres veces pregunta una sola vez y respeta respuesta sí o no', () => {
    installMockLocalStorage();
    const midNo = 'mer_order_no';

    assert.equal(loadExpenseOrderPref(midNo).order, 'description_first');
    assert.equal(recordAmountFirstSave(midNo).shouldShowQuestion, false); // 1
    assert.equal(recordAmountFirstSave(midNo).shouldShowQuestion, false); // 2
    const third = recordAmountFirstSave(midNo); // 3
    assert.equal(third.shouldShowQuestion, true);
    assert.equal(third.pref.amountFirstCount, 3);

    // Responder "no" fija contador en 3 y jamás vuelve a preguntar
    const declined = answerOrderQuestion(midNo, false);
    assert.equal(declined.order, 'description_first');
    assert.equal(declined.prompted, true);
    assert.equal(declined.amountFirstCount, 3);
    assert.equal(recordAmountFirstSave(midNo).shouldShowQuestion, false);
    assert.equal(recordAmountFirstSave(midNo).shouldShowQuestion, false);
    assert.equal(loadExpenseOrderPref(midNo).amountFirstCount, 3);

    // Responder "sí" invierte el orden permanentemente
    const midYes = 'mer_order_yes';
    recordAmountFirstSave(midYes);
    recordAmountFirstSave(midYes);
    assert.equal(recordAmountFirstSave(midYes).shouldShowQuestion, true);
    const accepted = answerOrderQuestion(midYes, true);
    assert.equal(accepted.order, 'amount_first');
    assert.equal(accepted.prompted, true);
    assert.equal(loadExpenseOrderPref(midYes).order, 'amount_first');
  });
});
