import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, m, useReducedMotion } from 'framer-motion';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  Check,
  ChevronRight,
  Hash,
  List,
  Loader2,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  StickyNote,
  Tag,
  Trash2,
  X
} from 'lucide-react';
import { getMerchantId } from '../api/client';
import { v2Api, type ExpensesResponse } from '../api/v2';
import { AnimatedAmount } from './AnimatedAmount';
import { ExpenseKeypad } from './ExpenseKeypad';
import { GastoRow } from './GastoRow';
import { useToast } from './toast-context';
import { useDialog } from '../hooks/useDialog';
import { hapticLight, hapticSuccess } from '../lib/haptics';
import {
  answerOrderQuestion,
  applyKeypadKey,
  CATEGORY_PULSE_MAX_MS,
  clearExpenseDraft,
  currencyConfig,
  evaluateExpenseExpression,
  EXPENSE_CATEGORIES,
  EXPENSE_CHANNELS,
  formatExpenseDateLabel,
  formatPenFromCents,
  formatTokenForDisplay,
  getCategoryMeta,
  getChannelLabel,
  getLimaDateString,
  getPendingNumberFromDescription,
  hasDraftContent,
  loadCategoryLearning,
  loadExpenseDraft,
  loadExpenseOrderPref,
  MAX_AMOUNT_NOTICE,
  MAX_EXPENSE_NOTE_LEN,
  MAX_EXPENSE_TAG_LEN,
  MAX_EXPENSE_TAGS,
  parsePastedDescription,
  QUICK_EXPENSE_TAGS,
  recordAmountFirstSave,
  recordCategoryLearning,
  sanitizeExpenseTags,
  saveExpenseDraft,
  suggestCategoryLocal,
  type ExpenseCategoryId,
  type ExpenseChannelId,
  type ExpenseDraft,
  type ExpenseOrderPref,
  type KeypadKey,
  type LearnedCategoryMap
} from '../lib/expenseCapture';

interface ExpensesSheetProps {
  open: boolean;
  onClose: () => void;
  onOpen?: () => void;
  onChanged?: () => void;
}

type SheetView = 'capture' | 'list';
type SubSheet = 'none' | 'tags' | 'category' | 'more';

const ENTRY_ANIMATION_MS = 250;
const DRAFT_PILL_MS = 5000;
const MIN_DESCRIPTION_LEN = 2;

function extractServerError(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { message?: unknown; data?: { error?: { message?: unknown } } };
    if (typeof rec.data?.error?.message === 'string' && rec.data.error.message.trim()) {
      return rec.data.error.message.trim();
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return rec.message.trim();
    }
  }
  return 'No pudimos guardar el gasto. Inténtalo de nuevo.';
}

export const ExpensesSheet: React.FC<ExpensesSheetProps> = ({
  open,
  onClose,
  onOpen,
  onChanged
}) => {
  const toast = useToast();
  const reduced = useReducedMotion();
  const merchantId = getMerchantId();

  const sheetRef = useRef<HTMLDivElement>(null);
  const descriptionInputRef = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);
  const startedByAmountRef = useRef(false);
  const hasAnyInputRef = useRef(false);
  const pendingRestoreRef = useRef<ExpenseDraft | null>(null);
  const pillTimerRef = useRef<number | null>(null);
  const catTimerRef = useRef<number | null>(null);
  const prevOpenRef = useRef(false);
  const lastSavedCategoryRef = useRef<ExpenseCategoryId | null>(null);

  const [view, setView] = useState<SheetView>('capture');
  const [subSheet, setSubSheet] = useState<SubSheet>('none');
  const [period, setPeriod] = useState<'today' | 'week' | 'month'>('today');
  const [data, setData] = useState<ExpensesResponse | null>(null);

  // Estado de captura
  const [description, setDescription] = useState('');
  const [amountExpr, setAmountExpr] = useState('');
  const [category, setCategory] = useState<ExpenseCategoryId | null>(null);
  const [categoryManual, setCategoryManual] = useState(false);
  const [channel, setChannel] = useState<ExpenseChannelId>('CASH');
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraftInput, setTagDraftInput] = useState('');
  const [note, setNote] = useState('');
  const [expenseDate, setExpenseDate] = useState<string | null>(null);
  const [activeField, setActiveField] = useState<'description' | 'amount'>('description');
  const [resolvingCategory, setResolvingCategory] = useState(false);

  // Regla de las tres veces y aprendizaje local
  const [orderPref, setOrderPref] = useState<ExpenseOrderPref>(() => loadExpenseOrderPref(merchantId));
  const [showOrderQuestion, setShowOrderQuestion] = useState(false);
  const [learnedMap, setLearnedMap] = useState<LearnedCategoryMap>(() => loadCategoryLearning(merchantId));

  // Borrador 24 h y píldora flotante 5 s
  const [storedDraft, setStoredDraft] = useState<ExpenseDraft | null>(() => loadExpenseDraft(merchantId));
  const [pillDraft, setPillDraft] = useState<ExpenseDraft | null>(null);
  const [pillKey, setPillKey] = useState(0);

  // Retroalimentación, errores y estado de envío
  const [amountNotice, setAmountNotice] = useState<string | null>(null);
  const [validationHint, setValidationHint] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [shakeCount, setShakeCount] = useState(0);
  const [entryKey, setEntryKey] = useState(0);
  const [osKeyboardOpen, setOsKeyboardOpen] = useState(false);

  const evalRes = useMemo(() => evaluateExpenseExpression(amountExpr), [amountExpr]);
  const pendingNumber = useMemo(
    () => (amountExpr === '' ? getPendingNumberFromDescription(description) : null),
    [amountExpr, description]
  );

  // Monto efectivo que muestra la burbuja viva
  const liveAmountCents = useMemo(() => {
    if (evalRes.status === 'ok' && evalRes.cents !== null) return evalRes.cents;
    if (pendingNumber !== null) return pendingNumber.cents;
    return 0;
  }, [evalRes, pendingNumber]);

  const liveAmountMuted = amountExpr === '' || evalRes.status !== 'ok';

  // Detectar teclado virtual del SO para ceder espacio vertical sin tapar fila, accesos ni botón
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const vv = window.visualViewport;
    if (!vv) return;
    const baseline = Math.max(window.innerHeight, vv.height);
    const check = () => {
      const keyboardLikely = vv.height < baseline * 0.78 || vv.height < 470;
      setOsKeyboardOpen(keyboardLikely);
    };
    check();
    vv.addEventListener('resize', check);
    return () => {
      vv.removeEventListener('resize', check);
      setOsKeyboardOpen(false);
    };
  }, [open]);

  const loadExpenses = useCallback(() => {
    v2Api
      .getExpenses(period)
      .then(setData)
      .catch(() => toast.error('No pudimos cargar tus gastos.'));
  }, [period, toast]);

  useEffect(() => {
    if (!open) return;
    loadExpenses();
  }, [open, loadExpenses]);

  const clearPillTimer = useCallback(() => {
    if (pillTimerRef.current !== null) {
      window.clearTimeout(pillTimerRef.current);
      pillTimerRef.current = null;
    }
  }, []);

  const clearCategoryTimer = useCallback(() => {
    if (catTimerRef.current !== null) {
      window.clearTimeout(catTimerRef.current);
      catTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPillTimer();
      clearCategoryTimer();
    };
  }, [clearPillTimer, clearCategoryTimer]);

  const scheduleCategoryResolution = useCallback(
    (nextDesc: string, isManual: boolean, nextAmountExpr: string) => {
      clearCategoryTimer();
      if (isManual) {
        setResolvingCategory(false);
        return;
      }
      const trimmed = nextDesc.trim();
      const nextPending =
        nextAmountExpr === '' ? getPendingNumberFromDescription(nextDesc) : null;
      if (trimmed.length < 3 || nextPending !== null) {
        setResolvingCategory(false);
        if (trimmed.length === 0 && lastSavedCategoryRef.current === null) {
          setCategory(null);
        }
        return;
      }

      const matched = suggestCategoryLocal(trimmed, {
        learned: learnedMap,
        history: data?.items
      });

      if (reduced) {
        setResolvingCategory(false);
        setCategory(matched);
        return;
      }

      setResolvingCategory(true);
      if (matched) {
        catTimerRef.current = window.setTimeout(() => {
          setCategory(matched);
          setResolvingCategory(false);
          catTimerRef.current = null;
        }, 170);
      } else {
        // Sin coincidencia: tope máximo del pulso a 1500 ms y cae a "Sin categoría"
        setCategory(null);
        catTimerRef.current = window.setTimeout(() => {
          setResolvingCategory(false);
          catTimerRef.current = null;
        }, CATEGORY_PULSE_MAX_MS);
      }
    },
    [clearCategoryTimer, learnedMap, data?.items, reduced]
  );

  const focusDescriptionSoon = useCallback(
    (delayMs: number) => {
      const timer = window.setTimeout(() => {
        descriptionInputRef.current?.focus({ preventScroll: true });
      }, delayMs);
      return timer;
    },
    []
  );

  const applyDraftIntoCapture = useCallback(
    (draft: ExpenseDraft) => {
      clearCategoryTimer();
      setView('capture');
      setSubSheet('none');
      setDescription(draft.description);
      setAmountExpr(draft.amountExpr);
      setCategory(draft.category);
      setCategoryManual(draft.categoryManual);
      setChannel(draft.channel);
      setTags(draft.tags ?? []);
      setTagDraftInput('');
      setNote(draft.note ?? '');
      setExpenseDate(draft.expenseDate ?? null);
      setActiveField(draft.activeField);
      setResolvingCategory(false);
      setAmountNotice(null);
      setValidationHint(null);
      setServerError(null);
      hasAnyInputRef.current = hasDraftContent(draft);
      startedByAmountRef.current = false;
      clearExpenseDraft(merchantId);
      setStoredDraft(null);
    },
    [merchantId, clearCategoryTimer]
  );

  const resetCaptureSession = useCallback(
    (pref: ExpenseOrderPref, keepCategory: ExpenseCategoryId | null) => {
      clearCategoryTimer();
      setDescription('');
      setAmountExpr('');
      setCategory(keepCategory);
      setCategoryManual(false);
      setChannel('CASH');
      setTags([]);
      setTagDraftInput('');
      setNote('');
      setExpenseDate(null);
      setActiveField(pref.order === 'amount_first' ? 'amount' : 'description');
      setResolvingCategory(false);
      setAmountNotice(null);
      setValidationHint(null);
      setServerError(null);
      startedByAmountRef.current = false;
      hasAnyInputRef.current = false;
    },
    [clearCategoryTimer]
  );

  // Al abrir la hoja (solo en transición false -> true): preparar sesión, leer preferencias/borrador y enfocar tras 250 ms
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open || wasOpen) return;

    clearPillTimer();
    setPillDraft(null);
    setSubSheet('none');
    setEntryKey((k) => k + 1);

    const freshPref = loadExpenseOrderPref(merchantId);
    setOrderPref(freshPref);
    setShowOrderQuestion(freshPref.amountFirstCount >= 3 && !freshPref.prompted);
    setLearnedMap(loadCategoryLearning(merchantId));

    const draftToRestore = pendingRestoreRef.current;
    pendingRestoreRef.current = null;

    let targetField: 'description' | 'amount' =
      freshPref.order === 'amount_first' ? 'amount' : 'description';

    if (draftToRestore) {
      applyDraftIntoCapture(draftToRestore);
      targetField = draftToRestore.activeField;
    } else {
      setView('capture');
      setStoredDraft(loadExpenseDraft(merchantId));
      resetCaptureSession(freshPref, lastSavedCategoryRef.current);
    }

    if (targetField === 'description') {
      const t = focusDescriptionSoon(reduced ? 120 : ENTRY_ANIMATION_MS);
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [
    open,
    merchantId,
    reduced,
    clearPillTimer,
    applyDraftIntoCapture,
    resetCaptureSession,
    focusDescriptionSoon
  ]);

  // Al cerrar la hoja: detener cualquier pulso pendiente de categoría
  useEffect(() => {
    if (!open) {
      clearCategoryTimer();
    }
  }, [open, clearCategoryTimer]);

  // Cerrar hoja respetando subhojas, guardado en curso y píldora de borrador de 5 s
  const handleRequestClose = useCallback(() => {
    if (savingRef.current) return;
    if (subSheet !== 'none') {
      setSubSheet('none');
      return;
    }

    if (view === 'capture' && hasDraftContent({ description, amountExpr })) {
      const now = Date.now();
      const draftPayload: Omit<ExpenseDraft, 'savedAt'> = {
        description,
        amountExpr,
        category,
        categoryManual,
        channel,
        tags,
        note,
        expenseDate,
        activeField
      };
      const { saved, replacedPrevious } = saveExpenseDraft(merchantId, draftPayload, now);
      if (saved) {
        const fullDraft: ExpenseDraft = { ...draftPayload, savedAt: now };
        setStoredDraft(fullDraft);
        setPillDraft(fullDraft);
        setPillKey((k) => k + 1);
        clearPillTimer();
        pillTimerRef.current = window.setTimeout(() => {
          setPillDraft(null);
          pillTimerRef.current = null;
        }, DRAFT_PILL_MS);
        if (replacedPrevious) {
          toast.info('Se reemplazó el borrador anterior');
        }
      }
    }

    onClose();
  }, [
    subSheet,
    view,
    description,
    amountExpr,
    category,
    categoryManual,
    channel,
    tags,
    note,
    expenseDate,
    activeField,
    merchantId,
    clearPillTimer,
    toast,
    onClose
  ]);

  // useDialog atiende Escape, Tab y botón físico/gesto Atrás en Android (App.tsx despacha Escape)
  // initialFocus apunta al contenedor (-1) para no abrir el teclado del SO durante la animación de 250 ms
  useDialog(sheetRef, handleRequestClose, { enabled: open, initialFocus: sheetRef });

  // Promover número pendiente ("3") al monto y vaciar descripción
  const promotePendingToAmount = useCallback(
    (nextKey?: KeypadKey) => {
      if (!pendingNumber) return false;
      const base = pendingNumber.raw;
      clearCategoryTimer();
      setResolvingCategory(false);
      setDescription('');
      setActiveField('amount');
      setValidationHint(null);
      setServerError(null);
      descriptionInputRef.current?.blur();
      if (nextKey) {
        const res = applyKeypadKey(base, nextKey);
        setAmountExpr(res.nextExpr);
        setAmountNotice(res.notice);
      } else {
        setAmountExpr(base);
        setAmountNotice(null);
      }
      return true;
    },
    [pendingNumber, clearCategoryTimer]
  );

  const handleActivateAmount = useCallback(() => {
    if (saving) return;
    descriptionInputRef.current?.blur();
    if (pendingNumber) {
      promotePendingToAmount();
      return;
    }
    setActiveField('amount');
    setValidationHint(null);
  }, [saving, pendingNumber, promotePendingToAmount]);

  const handleActivateDescription = useCallback(() => {
    if (saving) return;
    setActiveField('description');
    setValidationHint(null);
    window.setTimeout(() => {
      descriptionInputRef.current?.focus({ preventScroll: true });
    }, 20);
  }, [saving]);

  const handleDescriptionChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (saving) return;
    const val = e.target.value;
    if (!hasAnyInputRef.current && val.length > 0) {
      hasAnyInputRef.current = true;
      startedByAmountRef.current = false;
    }
    setDescription(val);
    setServerError(null);
    setValidationHint(null);
    scheduleCategoryResolution(val, categoryManual, amountExpr);
  };

  const handleDescriptionPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    if (saving) return;
    const pasted = e.clipboardData.getData('text');
    const parsed = parsePastedDescription(pasted);
    if (parsed.kind === 'amount') {
      e.preventDefault();
      if (parsed.overLimit) {
        setAmountNotice(MAX_AMOUNT_NOTICE);
        return;
      }
      if (!hasAnyInputRef.current) {
        hasAnyInputRef.current = true;
        startedByAmountRef.current = false;
      }
      setAmountExpr(parsed.expr);
      clearCategoryTimer();
      setResolvingCategory(false);
      setDescription('');
      setAmountNotice(null);
      setServerError(null);
      setValidationHint(null);
      setActiveField('amount');
      descriptionInputRef.current?.blur();
    }
  };

  const handleKeypadKey = useCallback(
    (key: KeypadKey) => {
      if (saving) return;
      setServerError(null);
      setValidationHint(null);

      // Si hay número pendiente en descripción ("3"), tocar el teclado lo mueve al monto
      if (pendingNumber) {
        promotePendingToAmount(key);
        return;
      }

      // Regla de las tres veces: solo cuenta si el primer ingreso es un dígito con descripción vacía
      if (!hasAnyInputRef.current && /^[0-9]$/.test(key) && description === '' && amountExpr === '') {
        hasAnyInputRef.current = true;
        startedByAmountRef.current = true;
      } else if (!hasAnyInputRef.current && key !== 'BACKSPACE' && key !== 'CLEAR') {
        hasAnyInputRef.current = true;
      }

      if (activeField !== 'amount') {
        descriptionInputRef.current?.blur();
        setActiveField('amount');
      }

      const { nextExpr, notice } = applyKeypadKey(amountExpr, key);
      setAmountExpr(nextExpr);
      setAmountNotice(notice);
    },
    [saving, pendingNumber, promotePendingToAmount, description, amountExpr, activeField]
  );

  const handleLongPressClear = useCallback(() => {
    if (saving) return;
    if (pendingNumber) {
      setDescription('');
    }
    setAmountExpr('');
    setAmountNotice(null);
    setValidationHint(null);
    setServerError(null);
    if (!reduced) {
      setShakeCount((c) => c + 1);
    }
  }, [saving, pendingNumber, reduced]);

  // Soporte de teclado físico cuando el monto está activo (sin interferir con inputs)
  useEffect(() => {
    if (!open || view !== 'capture' || subSheet !== 'none' || activeField !== 'amount' || saving) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        handleKeypadKey(e.key as KeypadKey);
      } else if (e.key === '.' || e.key === ',') {
        e.preventDefault();
        handleKeypadKey('.');
      } else if (e.key === '+' || e.key === '-' || e.key === '*' || e.key === '/') {
        e.preventDefault();
        handleKeypadKey(e.key as KeypadKey);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        handleKeypadKey('BACKSPACE');
      } else if (e.key === 'Delete') {
        e.preventDefault();
        handleKeypadKey('CLEAR');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, view, subSheet, activeField, saving, handleKeypadKey]);

  const handleSave = useCallback(async () => {
    if (savingRef.current) return;

    // Si aún falta monto y hay número pendiente o descripción lista, el botón pasa a capturar monto
    if (amountExpr === '') {
      if (pendingNumber) {
        promotePendingToAmount();
        return;
      }
      if (description.trim().length >= MIN_DESCRIPTION_LEN) {
        handleActivateAmount();
        return;
      }
      setValidationHint('Ingresa descripción y monto del gasto.');
      toast.error('Ingresa descripción y monto del gasto.');
      return;
    }

    if (evalRes.status === 'overflow') {
      setAmountNotice(MAX_AMOUNT_NOTICE);
      return;
    }
    if (evalRes.status === 'div_by_zero' || evalRes.status === 'negative' || evalRes.status === 'invalid') {
      setValidationHint(evalRes.errorMessage);
      return;
    }

    const cents = evalRes.cents ?? 0;
    const trimmedDesc = description.trim();
    if (trimmedDesc.length < MIN_DESCRIPTION_LEN || cents < currencyConfig.minAmountCents) {
      setValidationHint('Ingresa descripción y monto del gasto.');
      toast.error('Ingresa descripción y monto del gasto.');
      return;
    }

    if (cents > currencyConfig.maxAmountCents) {
      setAmountNotice(MAX_AMOUNT_NOTICE);
      return;
    }

    savingRef.current = true;
    setSaving(true);
    setServerError(null);
    setValidationHint(null);

    const finalCategory: ExpenseCategoryId = category ?? 'OTROS';
    const startedWithAmount = startedByAmountRef.current;

    const todayLima = getLimaDateString(0);
    const trimmedNote = note.trim();
    const cleanTags = sanitizeExpenseTags(tags);

    try {
      await v2Api.createExpense({
        category: finalCategory,
        description: trimmedDesc,
        amount_cents: cents,
        channel,
        ...(expenseDate && expenseDate !== todayLima ? { occurred_at: expenseDate } : {}),
        ...(cleanTags.length > 0 ? { tags: cleanTags } : {}),
        ...(trimmedNote.length > 0 ? { note: trimmedNote } : {})
      });

      hapticSuccess();
      const updatedLearned = recordCategoryLearning(merchantId, trimmedDesc, finalCategory);
      setLearnedMap(updatedLearned);

      clearExpenseDraft(merchantId);
      setStoredDraft(null);
      setPillDraft(null);
      clearPillTimer();

      let shouldPromptOrder = false;
      let latestPref = orderPref;
      if (startedWithAmount) {
        const res = recordAmountFirstSave(merchantId);
        latestPref = res.pref;
        shouldPromptOrder = res.shouldShowQuestion;
        setOrderPref(res.pref);
      }

      lastSavedCategoryRef.current = finalCategory;
      resetCaptureSession(latestPref, finalCategory);
      toast.success('Gasto registrado y descontado de tu utilidad neta.');
      loadExpenses();
      onChanged?.();

      if (shouldPromptOrder) {
        setShowOrderQuestion(true);
        setView('capture');
      } else {
        setView('list');
      }
    } catch (err: unknown) {
      setServerError(extractServerError(err));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [
    amountExpr,
    pendingNumber,
    promotePendingToAmount,
    description,
    handleActivateAmount,
    evalRes,
    category,
    channel,
    tags,
    note,
    expenseDate,
    merchantId,
    clearPillTimer,
    orderPref,
    resetCaptureSession,
    toast,
    loadExpenses,
    onChanged
  ]);

  const handleDeleteExpense = async (id: string) => {
    hapticLight();
    try {
      await v2Api.deleteExpense(id);
      loadExpenses();
      onChanged?.();
      toast.info('Gasto eliminado.');
    } catch {
      toast.error('No pudimos eliminar el gasto.');
    }
  };

  const handleAnswerOrder = (preferAmountFirst: boolean) => {
    hapticLight();
    const updated = answerOrderQuestion(merchantId, preferAmountFirst);
    setOrderPref(updated);
    setShowOrderQuestion(false);
    if (preferAmountFirst && description === '' && amountExpr === '') {
      setActiveField('amount');
      descriptionInputRef.current?.blur();
    }
  };

  const handleRestoreFromPill = () => {
    if (!pillDraft) return;
    hapticLight();
    clearPillTimer();
    pendingRestoreRef.current = pillDraft;
    setPillDraft(null);
    onOpen?.();
  };

  const handleDiscardPill = (e: React.MouseEvent) => {
    e.stopPropagation();
    hapticLight();
    clearPillTimer();
    setPillDraft(null);
    clearExpenseDraft(merchantId);
    setStoredDraft(null);
  };

  const handleRestoreStoredDraft = () => {
    if (!storedDraft) return;
    hapticLight();
    applyDraftIntoCapture(storedDraft);
    if (storedDraft.activeField === 'description') {
      focusDescriptionSoon(80);
    }
  };

  const handleDiscardStoredDraft = (e: React.MouseEvent) => {
    e.stopPropagation();
    hapticLight();
    clearExpenseDraft(merchantId);
    setStoredDraft(null);
  };

  const isAmountMissing = amountExpr === '';
  const hasValidAmount =
    evalRes.status === 'ok' &&
    evalRes.cents !== null &&
    evalRes.cents >= currencyConfig.minAmountCents &&
    evalRes.cents <= currencyConfig.maxAmountCents;
  const hasValidDesc = description.trim().length >= MIN_DESCRIPTION_LEN;

  // Botón principal: "Ingresar monto" cuando falta el monto, "Anotar gasto" cuando ya hay monto.
  const ctaLabel = isAmountMissing ? 'Ingresar monto' : 'Anotar gasto';
  const ctaDisabled = saving
    ? true
    : isAmountMissing
      ? pendingNumber === null && !hasValidDesc
      : !hasValidAmount || !hasValidDesc;

  // Mensaje inline cuando el monto está por debajo del mínimo (ej. 0.09), descripción de 1 carácter o expresión inválida
  const inlineAmountError =
    amountNotice ??
    (evalRes.status === 'div_by_zero' ||
    evalRes.status === 'negative' ||
    evalRes.status === 'overflow' ||
    evalRes.status === 'invalid'
      ? evalRes.errorMessage
      : evalRes.status === 'ok' && evalRes.cents !== null && evalRes.cents > 0 && evalRes.cents < currencyConfig.minAmountCents
        ? 'Ingresa descripción y monto del gasto.'
        : null);

  const inlineDescriptionHint =
    !inlineAmountError &&
    !validationHint &&
    description.trim().length === 1 &&
    amountExpr !== ''
      ? 'Ingresa descripción y monto del gasto.'
      : null;

  const selectedCategoryMeta = getCategoryMeta(category);
  const selectedChannelLabel = getChannelLabel(channel);
  const todayLimaDate = getLimaDateString(0);
  const yesterdayLimaDate = getLimaDateString(-1);
  const expenseDateLabel =
    expenseDate && expenseDate !== todayLimaDate ? formatExpenseDateLabel(expenseDate) : null;
  const moreExtrasCount =
    (channel !== 'CASH' ? 1 : 0) +
    (expenseDateLabel ? 1 : 0) +
    (note.trim().length > 0 ? 1 : 0);
  const isAmountFirst = orderPref.order === 'amount_first';

  const toggleTag = (label: string) => {
    hapticLight();
    const lower = label.trim().toLowerCase();
    setTags((prev) => {
      if (prev.some((t) => t.toLowerCase() === lower)) {
        return prev.filter((t) => t.toLowerCase() !== lower);
      }
      return sanitizeExpenseTags([...prev, label]);
    });
  };

  const commitCustomTag = () => {
    const cleaned = tagDraftInput.trim().replace(/\s+/g, ' ').slice(0, MAX_EXPENSE_TAG_LEN);
    if (!cleaned) return;
    hapticLight();
    setTags((prev) => sanitizeExpenseTags([...prev, cleaned]));
    setTagDraftInput('');
  };

  // Mostrar el teclado numérico propio siempre que el teclado del SO no esté ocupando la pantalla en descripción
  const showKeypad = !(activeField === 'description' && osKeyboardOpen);

  // Texto principal de la fila de monto
  const amountDisplayText = useMemo(() => {
    if (amountExpr === '') {
      if (pendingNumber !== null) {
        return formatPenFromCents(pendingNumber.cents);
      }
      return 'S/ 0.00';
    }
    if (evalRes.hasOperator) {
      if (evalRes.status === 'ok' && evalRes.cents !== null) {
        return formatPenFromCents(evalRes.cents);
      }
      return `${currencyConfig.symbol} —`;
    }
    return `${currencyConfig.symbol} ${formatTokenForDisplay(amountExpr)}`;
  }, [amountExpr, pendingNumber, evalRes]);

  const descriptionFieldNode = (
    <div key="field-description" className="space-y-1">
      <div
        onClick={handleActivateDescription}
        className={`exp-surface rounded-[16px] min-h-[48px] px-3.5 flex items-center gap-2 transition-colors ${
          activeField === 'description' ? 'exp-border-focus' : 'exp-border'
        }`}
      >
        <input
          ref={descriptionInputRef}
          type="text"
          inputMode="text"
          enterKeyHint="next"
          maxLength={140}
          disabled={saving}
          value={description}
          onFocus={() => setActiveField('description')}
          onChange={handleDescriptionChange}
          onPaste={handleDescriptionPaste}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (pendingNumber) {
                promotePendingToAmount();
              } else if (isAmountMissing) {
                handleActivateAmount();
              } else {
                void handleSave();
              }
            }
          }}
          placeholder="¿Qué compraste? Ej. café, bolsas, luz"
          aria-label="Descripción del gasto"
          className="w-full bg-transparent outline-none font-body text-[0.9375rem] leading-[1.35] exp-ink placeholder:text-[#4a5f7e] py-2"
        />
        {description.length > 0 && !saving && (
          <button
            type="button"
            aria-label="Borrar descripción"
            onClick={(e) => {
              e.stopPropagation();
              hapticLight();
              setDescription('');
              setValidationHint(null);
              scheduleCategoryResolution('', categoryManual, amountExpr);
            }}
            className="w-9 h-9 -mr-1 rounded-full flex items-center justify-center exp-muted shrink-0 cursor-pointer"
          >
            <X size={16} />
          </button>
        )}
      </div>
      {pendingNumber !== null && (
        <p className="text-[12px] leading-[16px] exp-muted px-1">
          ¿Es un monto? Toca <span className="font-semibold exp-ink">Ingresar monto</span> o el teclado para pasar{' '}
          <span className="font-semibold tabular-nums exp-ink">{formatPenFromCents(pendingNumber.cents)}</span> al monto.
        </p>
      )}
    </div>
  );

  const amountFieldNode = (
    <div key="field-amount" className="space-y-1">
      {/* Expresión aritmética en vivo arriba de la fila de monto */}
      {evalRes.hasOperator && (
        <div
          data-expense-expression="1"
          aria-live="polite"
          className="flex items-center justify-between gap-2 px-1.5 font-body text-[13px] leading-[18px] tabular-nums"
        >
          <span className="exp-muted truncate">{evalRes.formattedExpression}</span>
          {evalRes.status === 'ok' && (
            <span className="font-display font-bold exp-accent whitespace-nowrap shrink-0">
              = {evalRes.formattedResult}
            </span>
          )}
        </div>
      )}

      <div
        key={`amt-shake-${shakeCount}`}
        role="button"
        tabIndex={0}
        aria-label={`Monto del gasto: ${amountDisplayText}`}
        aria-pressed={activeField === 'amount'}
        onClick={handleActivateAmount}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleActivateAmount();
          }
        }}
        className={`exp-surface rounded-[16px] min-h-[48px] px-3.5 py-1.5 flex items-center justify-between gap-2 cursor-pointer select-none ${
          inlineAmountError
            ? 'exp-border-error'
            : activeField === 'amount'
              ? 'exp-border-focus'
              : 'exp-border'
        } ${shakeCount > 0 && !reduced ? 'exp-shake' : ''}`}
      >
        <span className="font-display text-[0.8125rem] font-semibold exp-muted shrink-0">
          {pendingNumber !== null && amountExpr === '' ? 'Vista previa' : 'Monto'}
        </span>
        <span
          data-expense-amount-display="1"
          className={`font-display text-[1.3125rem] leading-[1.25] font-bold tabular-nums whitespace-nowrap ${
            amountExpr === '' || evalRes.status !== 'ok' ? 'exp-muted' : 'exp-ink'
          }`}
        >
          {amountDisplayText}
        </span>
      </div>

      {inlineAmountError && (
        <p
          role="alert"
          className="flex items-center gap-1.5 px-1.5 text-[12px] leading-[16px] font-medium exp-ink"
        >
          <AlertCircle size={14} className="shrink-0 exp-ink" aria-hidden="true" />
          <span>{inlineAmountError}</span>
        </p>
      )}
    </div>
  );

  // Píldora flotante de borrador (5 s después de cerrar con contenido)
  const pillEval = pillDraft ? evaluateExpenseExpression(pillDraft.amountExpr) : null;
  const pillPending =
    pillDraft && pillDraft.amountExpr === ''
      ? getPendingNumberFromDescription(pillDraft.description)
      : null;
  const pillCents =
    pillEval?.status === 'ok' && pillEval.cents !== null
      ? pillEval.cents
      : pillPending?.cents ?? 0;
  const pillCatMeta = getCategoryMeta(pillDraft?.category);

  // Resumen de borrador guardado para mostrar en listado de gastos (sobrevive 24 h)
  const storedDraftEval = storedDraft ? evaluateExpenseExpression(storedDraft.amountExpr) : null;
  const storedDraftPending =
    storedDraft && storedDraft.amountExpr === ''
      ? getPendingNumberFromDescription(storedDraft.description)
      : null;
  const storedDraftCents =
    storedDraftEval?.status === 'ok' && storedDraftEval.cents !== null
      ? storedDraftEval.cents
      : storedDraftPending?.cents ?? 0;
  const storedDraftCatMeta = getCategoryMeta(storedDraft?.category);

  const sheetContent = (
    <>
      {/* Píldora flotante de borrador de 5 s anclada arriba al cerrar con contenido */}
      <AnimatePresence>
        {!open && pillDraft && (
          <m.div
            key={`draft-pill-${pillKey}`}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: -16, scale: 0.92 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: -12, scale: 0.94 }}
            transition={{ duration: reduced ? 0.12 : 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="exp-light-root fixed top-[max(10px,calc(env(safe-area-inset-top,0px)+8px))] inset-x-0 z-[75] px-3 flex justify-center pointer-events-none"
          >
            <div
              data-expense-draft-pill="1"
              role="button"
              tabIndex={0}
              aria-label="Recuperar borrador de gasto"
              onClick={handleRestoreFromPill}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleRestoreFromPill();
                }
              }}
              className="pointer-events-auto relative overflow-hidden w-full max-w-[348px] exp-surface exp-border rounded-[24px] shadow-[0_8px_24px_rgba(11,37,69,0.14)] pl-2.5 pr-1.5 py-2 flex items-center gap-2.5 cursor-pointer"
            >
              {/* Orbe de categoría */}
              <div className="relative w-9 h-9 shrink-0 flex items-center justify-center">
                <span className="w-9 h-9 rounded-full exp-canvas exp-border flex items-center justify-center text-[16px]">
                  {pillCatMeta ? pillCatMeta.emoji : '🧾'}
                </span>
              </div>

              <div className="min-w-0 flex-1">
                <p className="font-display text-[13px] leading-[17px] font-semibold exp-ink truncate">
                  {pillDraft.description.trim() || 'Borrador sin descripción'}
                </p>
                <p className="font-body text-[11.5px] leading-[15px] exp-muted truncate">
                  Borrador guardado · Toca para volver
                </p>
              </div>

              <span className="font-display text-[13px] font-bold exp-accent tabular-nums whitespace-nowrap shrink-0">
                {formatPenFromCents(pillCents)}
              </span>

              <button
                type="button"
                aria-label="Descartar borrador"
                onClick={handleDiscardPill}
                className="w-10 h-10 rounded-full flex items-center justify-center exp-muted hover:exp-canvas shrink-0 cursor-pointer"
              >
                <X size={15} />
              </button>

              {/* Contador visual de 5 s animado exclusivamente con transform (scaleX) */}
              {!reduced && (
                <m.div
                  aria-hidden="true"
                  initial={{ scaleX: 1 }}
                  animate={{ scaleX: 0 }}
                  transition={{ duration: DRAFT_PILL_MS / 1000, ease: 'linear' }}
                  style={{ transformOrigin: '0% 50%' }}
                  className="pointer-events-none absolute bottom-0 inset-x-0 h-[3px] exp-primary"
                />
              )}
            </div>
          </m.div>
        )}
      </AnimatePresence>

      {/* Hoja principal "Anotar gasto" / "Gastos del día" */}
      <AnimatePresence>
        {open && (
          <m.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduced ? 0.12 : 0.18 }}
            className="exp-light-root fixed inset-0 z-[65] bg-[#0b2545]/40 flex items-end justify-center"
            onClick={handleRequestClose}
          >
            <m.div
              ref={sheetRef}
              tabIndex={-1}
              role="dialog"
              aria-modal="true"
              aria-label={view === 'capture' ? 'Anotar gasto' : 'Gastos del día'}
              initial={reduced ? { opacity: 0 } : { y: 28, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={reduced ? { opacity: 0 } : { y: 24, opacity: 0 }}
              transition={{ duration: reduced ? 0.12 : 0.24, ease: [0.22, 1, 0.36, 1] }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md max-h-[96dvh] exp-canvas rounded-t-[28px] shadow-[0_8px_24px_rgba(11,37,69,0.16)] flex flex-col overflow-hidden outline-none pt-2 pb-[max(12px,env(safe-area-inset-bottom))]"
            >
              {/* Asa superior DESIGN.md */}
              <div className="w-10 h-1 rounded-full exp-soft mx-auto mb-1.5 shrink-0" aria-hidden="true" />

              {/* Cabecera compacta */}
              <div className="px-4 pb-2 flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  {view === 'list' && (
                    <button
                      type="button"
                      aria-label="Volver a anotar gasto"
                      onClick={() => {
                        hapticLight();
                        setView('capture');
                      }}
                      className="w-11 h-11 -ml-1 rounded-full exp-surface exp-border flex items-center justify-center exp-ink shrink-0 cursor-pointer"
                    >
                      <ArrowLeft size={18} />
                    </button>
                  )}
                  <h2 className="font-display text-[18px] leading-[24px] font-bold exp-ink truncate">
                    {view === 'capture' ? 'Anotar gasto' : 'Gastos del día'}
                  </h2>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {view === 'capture' && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        hapticLight();
                        descriptionInputRef.current?.blur();
                        setView('list');
                      }}
                      aria-label="Ver listado de gastos"
                      className="min-h-[44px] px-3 rounded-full exp-surface exp-border font-display text-[13px] font-semibold exp-ink inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <List size={15} aria-hidden="true" />
                      <span>Gastos{data ? ` (${data.count})` : ''}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={saving}
                    aria-label="Cerrar gastos"
                    onClick={handleRequestClose}
                    className="w-11 h-11 rounded-full exp-surface exp-border flex items-center justify-center exp-ink cursor-pointer disabled:opacity-50"
                  >
                    <X size={18} />
                  </button>
                </div>
              </div>

              {/* VISTA 1: CAPTURA RÁPIDA EN UNA SOLA FRASE */}
              {view === 'capture' ? (
                <div className="flex-1 min-h-0 flex flex-col justify-between overflow-y-auto overflow-x-hidden px-4 gap-2.5">
                  <div className="space-y-2.5">
                    {/* Burbuja viva = exactamente el componente GastoRow real */}
                    <div className="relative pt-0.5">
                      {!reduced && (
                        <>
                          <div
                            key={`merc-a-${entryKey}`}
                            aria-hidden="true"
                            className="exp-mercury-a pointer-events-none absolute inset-0 rounded-[22px] exp-soft-tint"
                          />
                          <div
                            key={`merc-b-${entryKey}`}
                            aria-hidden="true"
                            className="exp-mercury-b pointer-events-none absolute inset-0 rounded-[18px] exp-surface"
                          />
                        </>
                      )}
                      <m.div
                        key={`bubble-${entryKey}`}
                        initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.86 }}
                        animate={{ opacity: 1, scale: 1 }}
                        transition={
                          reduced
                            ? { duration: 0.12 }
                            : { duration: 0.28, ease: [0.34, 1.32, 0.64, 1] }
                        }
                        className="relative"
                      >
                        <GastoRow
                          variant="live"
                          description={description}
                          amountCents={liveAmountCents}
                          amountMuted={liveAmountMuted}
                          categoryId={category}
                          channelId={channel}
                          occurredAt={null}
                          dateOverrideLabel={expenseDateLabel}
                          tags={tags}
                          resolvingCategory={resolvingCategory}
                        />
                      </m.div>
                    </div>

                    {/* Recuperación discreta si existe un borrador previo mientras la hoja está vacía */}
                    {storedDraft && !hasDraftContent({ description, amountExpr }) && (
                      <div className="exp-surface exp-border rounded-[16px] px-3 py-2 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={handleRestoreStoredDraft}
                          className="min-w-0 flex-1 flex items-center gap-2 text-left cursor-pointer min-h-[36px]"
                        >
                          <RotateCcw size={15} className="exp-accent shrink-0" aria-hidden="true" />
                          <span className="min-w-0 flex-1 font-body text-[13px] exp-ink truncate">
                            Borrador sin guardar:{' '}
                            <span className="font-semibold">
                              {storedDraft.description.trim() || formatPenFromCents(storedDraftCents)}
                            </span>
                          </span>
                        </button>
                        <button
                          type="button"
                          aria-label="Descartar borrador sin guardar"
                          onClick={handleDiscardStoredDraft}
                          className="w-9 h-9 rounded-full flex items-center justify-center exp-muted shrink-0 cursor-pointer"
                        >
                          <X size={15} />
                        </button>
                      </div>
                    )}

                    {/* Franja no bloqueante de la regla de las tres veces */}
                    {showOrderQuestion && (
                      <div
                        data-expense-order-question="1"
                        className="exp-soft-tint exp-border rounded-[18px] p-3 space-y-2.5"
                      >
                        <p className="font-body text-[13.5px] leading-[19px] font-medium exp-ink">
                          Sueles empezar por el monto. ¿Quieres poner el monto primero siempre?
                        </p>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => handleAnswerOrder(true)}
                            className="flex-1 min-w-[132px] min-h-[44px] px-3 rounded-full exp-primary font-display text-[13px] font-semibold cursor-pointer"
                          >
                            Sí, monto primero
                          </button>
                          <button
                            type="button"
                            onClick={() => handleAnswerOrder(false)}
                            className="flex-1 min-w-[132px] min-h-[44px] px-3 rounded-full exp-surface exp-border font-display text-[13px] font-semibold exp-ink cursor-pointer"
                          >
                            No, dejar la descripción primero
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Campos en orden configurado (por defecto: descripción arriba, monto abajo) */}
                    <div className="flex flex-col gap-2">
                      {isAmountFirst ? (
                        <>
                          {amountFieldNode}
                          {descriptionFieldNode}
                        </>
                      ) : (
                        <>
                          {descriptionFieldNode}
                          {amountFieldNode}
                        </>
                      )}
                    </div>

                    {/* Aviso de validación o error real del servidor (sin borrar datos) */}
                    {serverError ? (
                      <div
                        role="alert"
                        className="exp-surface exp-border-error rounded-[16px] p-3 flex items-center justify-between gap-2.5"
                      >
                        <div className="flex items-start gap-2 min-w-0">
                          <AlertCircle size={17} className="exp-ink shrink-0 mt-0.5" aria-hidden="true" />
                          <p className="font-body text-[13px] leading-[18px] exp-ink break-words">
                            {serverError}
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleSave()}
                          className="min-h-[40px] px-3 rounded-full exp-primary font-display text-[12.5px] font-semibold shrink-0 cursor-pointer"
                        >
                          Reintentar
                        </button>
                      </div>
                    ) : (validationHint || inlineDescriptionHint) && !inlineAmountError ? (
                      <p
                        role="alert"
                        className="flex items-center gap-1.5 px-1.5 text-[12px] leading-[16px] font-medium exp-ink"
                      >
                        <AlertCircle size={14} className="shrink-0 exp-ink" aria-hidden="true" />
                        <span>{validationHint ?? inlineDescriptionHint}</span>
                      </p>
                    ) : null}
                  </div>

                  {/* Zona inferior anclada al pulgar: 2 accesos + botón principal + teclado propio */}
                  <div className="space-y-2 pt-1 shrink-0">
                    {/* Revelación progresiva (§6.6): exactamente tres accesos: Etiquetas, Categoría y Más */}
                    <div
                      data-expense-access-bar="1"
                      className="grid grid-cols-3 gap-1.5"
                    >
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => {
                          hapticLight();
                          descriptionInputRef.current?.blur();
                          setSubSheet('tags');
                        }}
                        aria-label={
                          tags.length > 0
                            ? `Etiquetas: ${tags.join(', ')}`
                            : 'Agregar etiquetas'
                        }
                        className={`min-h-[44px] px-2.5 rounded-full font-display text-[0.78rem] font-semibold inline-flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50 ${
                          tags.length > 0
                            ? 'exp-primary'
                            : 'exp-soft-tint exp-border exp-ink'
                        }`}
                      >
                        <Hash size={14} className="shrink-0" aria-hidden="true" />
                        <span className="truncate">
                          {tags.length === 0
                            ? 'Etiquetas'
                            : tags.length === 1
                              ? tags[0]
                              : `${tags.length} etiq.`}
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => {
                          hapticLight();
                          descriptionInputRef.current?.blur();
                          setSubSheet('category');
                        }}
                        aria-label={
                          selectedCategoryMeta
                            ? `Categoría: ${selectedCategoryMeta.label}`
                            : 'Elegir categoría'
                        }
                        className={`min-h-[44px] px-2.5 rounded-full font-display text-[0.78rem] font-semibold inline-flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50 ${
                          selectedCategoryMeta
                            ? 'exp-primary'
                            : 'exp-soft-tint exp-border exp-ink'
                        }`}
                      >
                        {selectedCategoryMeta ? (
                          <span aria-hidden="true">{selectedCategoryMeta.emoji}</span>
                        ) : (
                          <Tag size={14} className="shrink-0" aria-hidden="true" />
                        )}
                        <span className="truncate">
                          {selectedCategoryMeta ? selectedCategoryMeta.label : 'Categoría'}
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => {
                          hapticLight();
                          descriptionInputRef.current?.blur();
                          setSubSheet('more');
                        }}
                        aria-label={`Más opciones. Canal: ${selectedChannelLabel}, Fecha: ${expenseDateLabel ?? 'Hoy'}`}
                        className={`min-h-[44px] px-2.5 rounded-full font-display text-[0.78rem] font-semibold inline-flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50 ${
                          moreExtrasCount > 0
                            ? 'exp-primary'
                            : 'exp-soft-tint exp-border exp-ink'
                        }`}
                      >
                        <SlidersHorizontal size={14} className="shrink-0" aria-hidden="true" />
                        <span className="truncate">
                          {moreExtrasCount === 0
                            ? 'Más'
                            : moreExtrasCount === 1 && channel !== 'CASH'
                              ? selectedChannelLabel
                              : moreExtrasCount === 1 && expenseDateLabel
                                ? expenseDateLabel
                                : `Más (${moreExtrasCount})`}
                        </span>
                      </button>
                    </div>

                    {/* Botón principal único a ancho completo */}
                    <button
                      type="button"
                      data-expense-primary-cta="1"
                      disabled={ctaDisabled}
                      onClick={() => void handleSave()}
                      className="w-full min-h-[48px] rounded-full exp-primary font-display text-[1rem] font-semibold flex items-center justify-center gap-2 cursor-pointer transition-opacity"
                    >
                      {saving ? (
                        <>
                          <Loader2 size={18} className="motion-safe:animate-spin" aria-hidden="true" />
                          <span>Guardando…</span>
                        </>
                      ) : (
                        <span>{ctaLabel}</span>
                      )}
                    </button>

                    {/* Teclado numérico propio 4x5 */}
                    {showKeypad && (
                      <ExpenseKeypad
                        disabled={saving}
                        onKey={handleKeypadKey}
                        onLongPressClear={handleLongPressClear}
                      />
                    )}
                  </div>
                </div>
              ) : (
                /* VISTA 2: LISTADO DE GASTOS DEL PERIODO (reutiliza GastoRow + borrado + borrador) */
                <div className="flex-1 min-h-0 flex flex-col px-4 gap-3 overflow-hidden">
                  {/* Resumen total y filtro de periodo */}
                  <div className="exp-surface exp-border rounded-[22px] p-3.5 flex items-center justify-between gap-2 shrink-0">
                    <div className="min-w-0">
                      <p className="font-display text-[12px] font-semibold uppercase tracking-wide exp-muted">
                        Total gastos
                      </p>
                      <p className="font-display text-[22px] leading-[28px] font-bold exp-ink tabular-nums">
                        <AnimatedAmount cents={data?.total_cents ?? 0} />
                      </p>
                    </div>

                    <div className="flex gap-1 p-1 rounded-full exp-canvas shrink-0">
                      {(['today', 'week', 'month'] as const).map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => {
                            hapticLight();
                            setPeriod(p);
                          }}
                          className={`min-h-[36px] px-3 rounded-full font-display text-[12px] font-semibold cursor-pointer ${
                            period === p ? 'exp-primary' : 'exp-muted'
                          }`}
                        >
                          {p === 'today' ? 'Hoy' : p === 'week' ? '7 días' : 'Mes'}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Entrada discreta de borrador guardado (< 24 h) */}
                  {storedDraft && (
                    <div
                      data-expense-list-draft="1"
                      className="exp-soft-tint exp-border rounded-[20px] px-3.5 py-2.5 flex items-center gap-3 shrink-0"
                    >
                      <button
                        type="button"
                        onClick={handleRestoreStoredDraft}
                        className="min-w-0 flex-1 flex items-center gap-3 text-left cursor-pointer min-h-[44px]"
                      >
                        <span className="w-10 h-10 rounded-full exp-surface flex items-center justify-center text-[18px] shrink-0">
                          {storedDraftCatMeta ? storedDraftCatMeta.emoji : '📝'}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block font-display text-[13px] font-semibold exp-accent">
                            Borrador sin guardar
                          </span>
                          <span className="block font-body text-[13px] exp-ink truncate">
                            {storedDraft.description.trim() || 'Sin descripción'} ·{' '}
                            <span className="font-semibold tabular-nums">
                              {formatPenFromCents(storedDraftCents)}
                            </span>
                          </span>
                        </span>
                        <ChevronRight size={16} className="exp-accent shrink-0" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label="Eliminar borrador sin guardar"
                        onClick={handleDiscardStoredDraft}
                        className="w-11 h-11 -mr-1.5 rounded-full flex items-center justify-center exp-muted shrink-0 cursor-pointer"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  )}

                  {/* Listado usando el componente único GastoRow */}
                  <div className="flex-1 min-h-0 overflow-y-auto space-y-2 pb-1">
                    {!data || data.items.length === 0 ? (
                      <div className="exp-surface exp-border rounded-[22px] p-6 text-center space-y-1">
                        <p className="font-display text-[15px] font-semibold exp-ink">
                          Sin gastos en este periodo
                        </p>
                        <p className="font-body text-[13px] exp-muted">
                          Anota tus compras del negocio para calcular tu utilidad real.
                        </p>
                      </div>
                    ) : (
                      data.items.map((item) => (
                        <GastoRow
                          key={item.id}
                          variant="list"
                          description={item.description}
                          amountCents={item.amount_cents}
                          categoryId={item.category}
                          channelId={item.channel}
                          tags={item.tags}
                          occurredAt={
                            item.occurred_at ??
                            (item as { created_at?: string }).created_at ??
                            null
                          }
                          onDelete={() => void handleDeleteExpense(item.id)}
                        />
                      ))
                    )}
                  </div>

                  {/* Acción fija para iniciar un nuevo gasto */}
                  <button
                    type="button"
                    onClick={() => {
                      hapticLight();
                      setView('capture');
                      resetCaptureSession(orderPref, lastSavedCategoryRef.current);
                      if (orderPref.order !== 'amount_first') {
                        focusDescriptionSoon(reduced ? 120 : ENTRY_ANIMATION_MS);
                      }
                    }}
                    className="w-full min-h-[52px] rounded-full exp-primary font-display text-[16px] font-semibold inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer"
                  >
                    <Plus size={18} aria-hidden="true" />
                    <span>Anotar gasto</span>
                  </button>
                </div>
              )}

              {/* SUBHOJA SECUNDARIA: CATEGORÍA (6 opciones en una pantalla) o MÁS (Canal) */}
              <AnimatePresence>
                {subSheet !== 'none' && (
                  <m.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: reduced ? 0.1 : 0.16 }}
                    onClick={() => setSubSheet('none')}
                    className="fixed inset-0 z-[70] bg-[#0b2545]/35 flex items-end justify-center"
                  >
                    <m.div
                      data-expense-subsheet={subSheet}
                      initial={reduced ? { opacity: 0 } : { y: 32, opacity: 0 }}
                      animate={{ y: 0, opacity: 1 }}
                      exit={reduced ? { opacity: 0 } : { y: 24, opacity: 0 }}
                      transition={{ duration: reduced ? 0.12 : 0.2, ease: [0.22, 1, 0.36, 1] }}
                      onClick={(e) => e.stopPropagation()}
                      className="w-full max-w-md exp-surface rounded-t-[28px] p-4 pb-[max(18px,env(safe-area-inset-bottom))] shadow-[0_8px_24px_rgba(11,37,69,0.16)] space-y-3"
                    >
                      <div className="w-10 h-1 rounded-full exp-soft mx-auto" aria-hidden="true" />
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="font-display text-[1.0625rem] font-bold exp-ink">
                          {subSheet === 'tags'
                            ? 'Etiquetas (opcional)'
                            : subSheet === 'category'
                              ? 'Elige una categoría'
                              : 'Más opciones'}
                        </h3>
                        <button
                          type="button"
                          aria-label="Cerrar opciones"
                          onClick={() => setSubSheet('none')}
                          className="w-11 h-11 rounded-full exp-canvas flex items-center justify-center exp-ink cursor-pointer"
                        >
                          <X size={18} />
                        </button>
                      </div>

                      {subSheet === 'tags' ? (
                        <div className="space-y-3">
                          <div className="flex items-center gap-2">
                            <div className="flex-1 exp-canvas exp-border rounded-[16px] min-h-[46px] px-3 flex items-center">
                              <input
                                type="text"
                                maxLength={MAX_EXPENSE_TAG_LEN}
                                value={tagDraftInput}
                                onChange={(e) => setTagDraftInput(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    commitCustomTag();
                                  }
                                }}
                                placeholder="Escribe una etiqueta…"
                                aria-label="Nueva etiqueta"
                                className="w-full bg-transparent outline-none font-body text-[0.9rem] exp-ink"
                              />
                            </div>
                            <button
                              type="button"
                              disabled={!tagDraftInput.trim() || tags.length >= MAX_EXPENSE_TAGS}
                              onClick={commitCustomTag}
                              className="min-h-[46px] px-4 rounded-full exp-primary font-display text-[0.875rem] font-semibold cursor-pointer shrink-0"
                            >
                              Agregar
                            </button>
                          </div>

                          <div className="flex flex-wrap gap-2">
                            {Array.from(new Set([...QUICK_EXPENSE_TAGS, ...tags])).map((tagName) => {
                              const active = tags.some(
                                (t) => t.toLowerCase() === tagName.toLowerCase()
                              );
                              return (
                                <button
                                  key={tagName}
                                  type="button"
                                  disabled={!active && tags.length >= MAX_EXPENSE_TAGS}
                                  onClick={() => toggleTag(tagName)}
                                  className={`min-h-[40px] px-3.5 rounded-full font-display text-[0.8125rem] font-semibold inline-flex items-center gap-1.5 cursor-pointer ${
                                    active ? 'exp-primary' : 'exp-canvas exp-border exp-ink'
                                  }`}
                                >
                                  {active && <Check size={14} aria-hidden="true" />}
                                  <span>#{tagName}</span>
                                </button>
                              );
                            })}
                          </div>

                          <p className="font-body text-[0.75rem] exp-muted">
                            Hasta {MAX_EXPENSE_TAGS} etiquetas por gasto. Son opcionales.
                          </p>
                        </div>
                      ) : subSheet === 'category' ? (
                        <div className="grid grid-cols-2 gap-2">
                          {EXPENSE_CATEGORIES.map((cat) => {
                            const selected = category === cat.id;
                            return (
                              <button
                                key={cat.id}
                                type="button"
                                onClick={() => {
                                  hapticLight();
                                  clearCategoryTimer();
                                  setCategory(cat.id);
                                  setCategoryManual(true);
                                  setResolvingCategory(false);
                                  setSubSheet('none');
                                }}
                                className={`min-h-[60px] p-3 rounded-[18px] text-left flex items-center gap-2.5 cursor-pointer transition-colors ${
                                  selected
                                    ? 'exp-primary'
                                    : 'exp-canvas exp-border exp-ink'
                                }`}
                              >
                                <span className="text-[20px] leading-none shrink-0" aria-hidden="true">
                                  {cat.emoji}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="block font-display text-[14px] font-semibold leading-tight truncate">
                                    {cat.label}
                                  </span>
                                  <span
                                    className={`block font-body text-[11px] leading-tight truncate mt-0.5 ${
                                      selected ? 'text-[#e6edfd]' : 'exp-muted'
                                    }`}
                                  >
                                    {cat.hint}
                                  </span>
                                </span>
                                {selected && <Check size={16} className="shrink-0" aria-hidden="true" />}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="space-y-4">
                          {/* Canal de pago */}
                          <div className="space-y-2">
                            <p className="font-display text-[0.8125rem] font-semibold exp-muted">
                              ¿Con qué pagaste?
                            </p>
                            <div className="grid grid-cols-2 gap-2">
                              {EXPENSE_CHANNELS.map((ch) => {
                                const selected = channel === ch.id;
                                return (
                                  <button
                                    key={ch.id}
                                    type="button"
                                    onClick={() => {
                                      hapticLight();
                                      setChannel(ch.id);
                                    }}
                                    className={`min-h-[46px] px-3.5 rounded-[16px] font-display text-[0.875rem] font-semibold flex items-center justify-between gap-2 cursor-pointer ${
                                      selected
                                        ? 'exp-primary'
                                        : 'exp-canvas exp-border exp-ink'
                                    }`}
                                  >
                                    <span>{ch.label}</span>
                                    {selected && <Check size={16} aria-hidden="true" />}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          {/* Fecha del gasto */}
                          <div className="space-y-2">
                            <p className="font-display text-[0.8125rem] font-semibold exp-muted inline-flex items-center gap-1.5">
                              <Calendar size={14} aria-hidden="true" />
                              <span>Fecha del gasto</span>
                            </p>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  hapticLight();
                                  setExpenseDate(null);
                                }}
                                className={`min-h-[44px] px-3.5 rounded-full font-display text-[0.8125rem] font-semibold cursor-pointer ${
                                  !expenseDate || expenseDate === todayLimaDate
                                    ? 'exp-primary'
                                    : 'exp-canvas exp-border exp-ink'
                                }`}
                              >
                                Hoy
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  hapticLight();
                                  setExpenseDate(yesterdayLimaDate);
                                }}
                                className={`min-h-[44px] px-3.5 rounded-full font-display text-[0.8125rem] font-semibold cursor-pointer ${
                                  expenseDate === yesterdayLimaDate
                                    ? 'exp-primary'
                                    : 'exp-canvas exp-border exp-ink'
                                }`}
                              >
                                Ayer
                              </button>
                              <div className="flex-1 exp-canvas exp-border rounded-full min-h-[44px] px-3 flex items-center">
                                <input
                                  type="date"
                                  aria-label="Elegir otra fecha del gasto"
                                  max={todayLimaDate}
                                  value={expenseDate ?? todayLimaDate}
                                  onChange={(e) => {
                                    const v = e.target.value;
                                    setExpenseDate(v && v !== todayLimaDate ? v : null);
                                  }}
                                  className="w-full bg-transparent outline-none font-body text-[0.8125rem] exp-ink"
                                />
                              </div>
                            </div>
                          </div>

                          {/* Nota opcional */}
                          <div className="space-y-1.5">
                            <p className="font-display text-[0.8125rem] font-semibold exp-muted inline-flex items-center gap-1.5">
                              <StickyNote size={14} aria-hidden="true" />
                              <span>Nota opcional</span>
                            </p>
                            <div className="exp-canvas exp-border rounded-[16px] px-3 py-2">
                              <input
                                type="text"
                                maxLength={MAX_EXPENSE_NOTE_LEN}
                                value={note}
                                onChange={(e) => setNote(e.target.value)}
                                placeholder="Ej. Boleta B001-120 o detalle extra"
                                aria-label="Nota del gasto"
                                className="w-full bg-transparent outline-none font-body text-[0.875rem] exp-ink"
                              />
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => {
                              hapticLight();
                              setSubSheet('none');
                            }}
                            className="w-full min-h-[48px] rounded-full exp-primary font-display text-[0.9375rem] font-semibold cursor-pointer"
                          >
                            Listo
                          </button>
                        </div>
                      )}
                    </m.div>
                  </m.div>
                )}
              </AnimatePresence>
            </m.div>
          </m.div>
        )}
      </AnimatePresence>
    </>
  );

  if (typeof document === 'undefined') return sheetContent;
  return createPortal(sheetContent, document.body);
};
