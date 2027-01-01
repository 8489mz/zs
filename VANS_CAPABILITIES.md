# قدرات التوزيع الميداني والفان

[فهرس النظام](SYSTEM_CAPABILITIES.md) · [الخريطة المعمارية](SYSTEM_BLUEPRINT.md) · [قواعد التوثيق](docs/capabilities/README.md)

## النطاق وملكية التوثيق

هذا هو ملف تفاصيل **التوزيع الميداني والفان** المعتمد للتحديثات القادمة. مسارات الملكية: مجال عابر للموديولات؛ راجع الأقسام ومسارات التنفيذ أدناه.

**حالة الدليل:** أُعيد تنظيم الوثائق في 25 أكتوبر 2026؛ لم تُعد اختبارات التشغيل في عملية النقل. نسب الجاهزية والتواريخ داخل السجلات المنقولة ادعاءات تاريخية بنطاقها، وليست اعتماداً جديداً. تحقق من الكود والاختبار والـcommit قبل اعتماد أي حالة.

**مجالات مرتبطة:** [التوصيل وأجور المناديب](DELIVERY_CAPABILITIES.md) · [المبيعات ونقاط البيع](SALES_CAPABILITIES.md) · [المخزون والمستودعات](INVENTORY_CAPABILITIES.md) · [الموارد البشرية والرواتب](HR_CAPABILITIES.md) · [المحاسبة والخزينة والقيود](ACCOUNTING_CAPABILITIES.md)

<a id="cap-van-safe-maintenance-guide"></a>
## دليل الصيانة والتعديل الآمن

المسارات المختصرة: `dr/` = `backend/src/modules/delivery-reps/`، و`fe/` = `frontend/src/features/delivery-reps/`، و`st/` = `frontend/src/features/settings/`.

### أ) سلسلة إضافة إعداد جديد للمندوب (ونقاط السقوط الصامت)

1. شاشة المشرف `fe/pages/van-admin/admin-settings-dialog.tsx`: الحالة، والتحميل في `useEffect`، ثم `fe/utils/van-settings-draft.ts` (الافتراضي وحمولة المتغير فقط).
2. الأنواع: `frontend/src/types/domain-models/settings.ts` و`system.ts`.
3. لو سيظهر في الإعدادات العامة أيضاً: `st/components/forms/SettingsMainForm.tsx` (القيم الافتراضية وhydrate)، `st/schemas/settings.schema.ts`، `buildSettingsUpdatePayload` في `st/contracts.ts` (**سقوط صامت 1**: بدونه لا يصل التعديل إلى السيرفر)، `st/components/forms/settings-field-metadata.ts`، `st/components/forms/tabs/sales-inventory/sales-inventory-van.tsx`.
4. `UpdateSettingsDto` كائن حر بلا تحقق لكل مفتاح؛ مدى القيمة يُفحص يدوياً في `backend/src/modules/settings/settings/settings-save.ts`.
5. `settings-read-allowlist.ts` (**سقوط صامت 2**: يحكم الكتابة أيضاً؛ المفتاح الناقص يُحذف ويُسجل في التدقيق فقط).
6. `settings-write-allowlist.ts`: البادئة `van` يملكها نشاط `wholesale_van` فقط (**سقوط صامت 3** لو الفان إضافة عند نشاط آخر: تغيير القيمة يُسقط ويظهر في `overriddenKeys` فقط).
7. قارئ السيرفر حسب النوع: `dr/services/van-blind-settings.helper.ts`، أو `dr/services/van-feature-lock.helper.ts`، أو `backend/src/common/utils/rep-settings.slice.ts`، أو `VAN_RECEIPT_SETTINGS_KEYS` في `active-trip-reads.helper.ts` للطباعة (**سقوط صامت 4**).
8. `dr/services/van-trip-lifecycle/get-active-trip.service.ts`: أضفه مرة واحدة في `sharedResponse` (**سقوط صامت 5** لو لم يدخل الرد)، ثم `van-trip-types.ts` (`GetActiveTripResult`) و`fe/api/van-sales/van-sales-types-*.ts`.
9. إعداد طباعة: `VAN_RECEIPT_MANAGED_KEYS` (**سقوط صامت 6**: تبقى قيمة قديمة على الهاتف؛ يحرسه `van-receipt-keys-parity.spec.ts`) ثم `resolveVanReceiptPrintOptions`. سمِّ المفتاح `vanPrintShow…` لأن تحويل النص `"false"` إلى منطقي مربوط بالاسم في `loadVanReceiptSettings`.
10. الأوفلاين: رد الرحلة يُحفظ كاملاً (`saveSnapshot`) بلا قائمة مفاتيح، لكن الشاشة يجب أن تتحمل غياب المفتاح في snapshot قديم.
11. أي قاعدة مالية أو رقابية تُنفذ في السيرفر، لا بإخفاء الزر فقط.

### ب) خريطة الصيانة السريعة

| الطلب | السهولة | الملفات | الفخاخ |
| --- | --- | --- | --- |
| 1. شكل/حقول إيصال 80مم | متوسط | `fe/utils/van-sales-receipt.utils.ts` (`buildVanSalePosDocument`). لنوع قسم جديد: `frontend/src/lib/pos-printing/` (`template-document.ts`، `model-lines.ts`، `model-thermal-canvas.ts`) | ملفات `pos-printing` مشتركة مع الكاشير؛ استخدم `extraMetaRows`/`extraSections`. لا يلزم APK جديد ما لم يتغير جسر `VanPrinter`؛ أي دالة جسر جديدة يُفحص وجودها قبل النداء. |
| 2. خصم / BOGO / سقف ائتمان | صعب | `dr/services/van-field-sales/execute-field-sale-internal.ts`، `van-bonus-entitlement-gate.helper.ts`، `dr/van-trip-reconciliation/evaluate-credit-limit-check.slice.ts`، `rep-settings.slice.ts`. الهاتف: `useVanSale.tsx`، `van-money.utils.ts`، `van-customer-credit.ts` | عدّل الطرفين معاً وإلا رفض السيرفر البيع وسجل اشتباه تلاعب بالسعر. أي تغيير في تسعير السيرفر (الشرائح، قوائم الأسعار، العروض) يلزمه تعديل `fe/utils/van-line-price.utils.ts` وملف الحالات `backend/test/fixtures/van-line-price-cases.json`. |
| 3. تارجت / عمولة | سهل | `dr/rep-target/rep-commission.slice.ts`، `rep-target-metrics.slice.ts`، `dr/services/rep-month-figures.helper.ts`، `van-targets.service.ts` | العرض يُحسب لحظياً، فتغيير المعادلة يغيّر أرقام الشهور السابقة (المستحق المسجل في `van_rep_commission_claims` بعد أول صرف لا يُعاد حسابه فيه). |
| 4. حقل جديد في الفاتورة / إذن التحميل / التصفية | متوسط | البيع: `ExecuteSaleDto`، `useVanSale.tsx`، `van-sale-offline-fallback.ts`، `recordOfflineSale`، `buildVanExecuteSaleSyncPayload`. الإذن: `submit-load-requisition.dto.ts`، `buildVanLoadRequisitionSyncPayload`. التصفية: `SubmitTripSettlementDto`، `useVanSettle.tsx` | اجعله اختيارياً وانشر السيرفر أولاً (`forbidNonWhitelisted` يرفض 400). نسيان الـ serializer يُسقط الحقل في الأوفلاين فقط. |
| 5. مرتجع / استبدال / موافقة مشرف | صعب | `dr/services/van-returns/*`، `dr/services/van-collections-and-swaps/*`، `assert-no-pending-trip-approvals.slice.ts`، `pin-gates.service.ts` | الموافقة تمس المخزون ودفتر العميل والعهدة والقيد معاً. PIN المشرف ملغى في هذه المسارات وفي التصفية (قرار المالك 2026-12-24)؛ بوابة الخصم الذكي في البيع وحدها تقبل `supervisorOverridePin`. |
| 6. عمود / فلتر تقرير | سهل | `dr/van-reports/van-reports-query.helper.ts`، `van-reports-query2.helper.ts`، `van-reports-tabs.service.ts`. الواجهة: `van-reports.api.ts`، `tab-tables.tsx`، `trips-tables.tsx`، `reports-export.ts` | أعمدة ورقة الملخص في Excel يدوية؛ ورقة التبويب تأخذ صفوف السيرفر كما هي. |
| 7. سلوك لعميل (مستأجر) واحد | متوسط | `van-feature-lock.helper.ts` + سلسلة الجزء (أ) | مفتاح إعداد افتراضيه مقفول؛ لا يُكتب اسم شركة في الكود. |
| 8. عملية أوفلاين جديدة | صعب | `fe/offline/van-offline-outbox.ts`، `van-offline-serializers.ts`، `van-sync.engine.ts`، `van-offline-snapshot.helper.ts`، `VanFailedOutboxBanner.tsx`، DTO بلاغ الحجر، `van-offline-quarantine-alert.service.ts` | تحتاج منع تكرار في السيرفر بـ `clientTxId`؛ النسخة القديمة من التطبيق تحجر النوع المجهول. |

### ج) قواعد أمان

1. طريقة دفع جديدة: حارس `UnhandledVanSalePaymentMethods` (`van-field-sales-types.ts`) ثم سلسلتا `execute-field-sale-internal.ts` و`payment_channel`، وقائمة `COLLECTION_PAYMENT_METHODS` للتحصيل.
2. `post-sale.ts` (`backend/src/modules/accounting/services/sales-returns-posting/`) و`frontend/src/lib/pos-printing/` مشتركان مع كل الأنشطة.
3. لا تضف منطقاً عاماً إلى `van-common.util.ts`؛ المشترك مع موديولات أخرى مكانه `backend/src/common/utils/`.
4. انقل منطقاً خارج `execute-field-sale-internal.ts` قبل الإضافة إليه (فوق سقف الحجم).

## التحديثات الحالية

عند تعديل قدرة، حدّث وصفها في مكانها أو أضف سجلاً بمعرّف ثابت: السلوك والحدود، مصادر الكود، الاختبارات ونتائجها الفعلية، تاريخ التحقق والـcommit. اربط المجالات المتأثرة دون نسخ تفاصيلها.

<a id="cap-van-discount-approval-otp-2026-12-30"></a>
### كود موافقة الخصم الاستثنائي لمرة واحدة (Supervisor Discount OTP) (2026-12-30)
- **السلوك والضوابط:**
  - يمكّن المشرف (`deliveryRepsAdmin`) من توليد كود موافقة عشوائي مشفّر من **6 أرقام (OTP)** صالح لفترة محدودة (5 إلى 60 دقيقة، افتراضياً 15 دقيقة) ولمندوب محدد أو لأي مندوب بالمنشأة مع سبب اختياري، عبر زر «كود خصم (OTP)» في هيدر مركز إدارة الفان (`VanDiscountOtpDialog`).
  - يُخزن الكود في جدول `van_discount_approval_otps` (هجرة `2040000000399_van_discount_approval_otps.ts`) بصورة هاش `bcrypt` فقط ولا يُحفظ النص الصريح في قاعدة البيانات أو سجل التدقيق؛ ويُعرض للمشرف مرة واحدة فور التوليد مع زر نسخ وإمكانية إلغاء الكود قبل استخدامه (`POST /api/van-sales/admin/discount-otps/:id/revoke`).
  - يتحقق `VanTripPinGatesService.verifySupervisorPin` من أكواد الـ OTP النشطة أولاً (مع فرض فصل المهام Maker-Checker لمنع اعتماد المندوب لنفسه)، وتُستهلك موافقة الـ OTP ذرياً داخل معاملة البيع عبر `VanSmartDiscountGate.consumeOtpIfUsed` بحيث لا يعمل الكود إلا على **فاتورة واحدة فقط** (مع ربطه بـ `consumed_sale_id` و`consumed_doc_no` واسم المشرف المُصدِر)، ولا يُحرق الكود عند فشل المعاملة أو إذا بقيت الفاتورة ضمن السقف الطبيعي؛ مع بقاء رمز المدير المشترك (`managerPin`) متوافقاً خلفياً.
  - **تحديث 2026-12-31 (التحديث الحي والسجل الدائم وتفاصيل الخصم والأصناف):**
    - إثراء `GET /api/van-sales/admin/discount-otps` ببارامترات `limit` و`offset` و`status` و`search` (على رقم الفاتورة والعميل والمندوب والمشرف والسبب وآخر رقمين)، مع إرجاع `total` و`hasMore` و`activeCount` وتفاصيل الفاتورة والأصناف (`saleDetails` عبر استعلامين مجمّعين بـ `IN` و`Map` في `van-discount-otp-sale-details.helper.ts`: العميل، قبل الخصم، خصم المندوب مفصولاً عن خصم الكاش الآلي، النسبة المئوية، الصافي، نطاق الخصم، وتفصيل كل صنف مع نسبة الخصم وشارة البيع أقل من التكلفة).
    - ترقية `VanDiscountOtpDialog` (`min(1140px, 95vw)`) بتحديث تلقائي كل 5 ثوانٍ طالما يوجد كود نشط (`activeCount > 0`) وزر تحديث يدوي وتحوّل تلقائي لبطاقة الكود المولّد إلى تأكيد أخضر فور الاستهلاك (`VanDiscountOtpGeneratedCard`)، مع سطور سجل دائمة قابلة للتمدد الموضعي (`VanDiscountOtpHistoryItem`) مغلقة افتراضياً وتفتح لتعرض تفاصيل العميل والخصم وجدول الأصناف ورابط الفاتورة المباشر.
- **مصادر التنفيذ:** `backend/src/database/migrations/2040000000399_van_discount_approval_otps.ts`، `backend/src/modules/delivery-reps/{dto/van-discount-otp.dto.ts,services/van-discount-approval-otp.service.ts,services/van-discount-otp-sale-details.helper.ts,controllers/van-discount-otp.controller.ts,services/van-trip-lifecycle/pin-gates.service.ts,services/van-field-sales/van-smart-discount-gate.helper.ts,services/van-field-sales/execute-field-sale-internal.ts}`، `frontend/src/features/delivery-reps/{api/van-sales/van-sales-admin-ops.ts,api/van-sales/van-sales-types-d.ts,components/van-admin/VanDiscountOtpDialog.tsx,components/van-admin/VanDiscountOtpHistoryItem.tsx,components/van-admin/VanDiscountOtpGeneratedCard.tsx,pages/van-admin/admin-header.tsx,pages/VanSalesAdminManagementPage.tsx,components/VanSaleCheckoutModal.tsx}`.
- **الاختبارات والحالة (2026-12-31، فرع `feat/van-otp-live-details-panel`):** نجاح `backend/test/critical/van-discount-approval-otp.spec.ts` (بما يشمل تفاصيل الفاتورة والأصناف وفصل خصم الكاش الآلي وكشف البيع أقل من التكلفة والفلترة والبحث والترقيم) و`frontend/src/features/delivery-reps/components/van-admin/VanDiscountOtpDialog.spec.tsx` (بما يشمل التمدد الموضعي للتفاصيل والتحديث اليدوي وتحوّل بطاقة الكود المولّد عند الاستهلاك الحي) وESLint بدون أخطاء؛ ومصفوفة CI الكاملة تُفحص على GitHub Actions.

<a id="cap-van-shortage-case-and-transfer-correction-2026-12-29"></a>
### ملف تتبع العجز الموحّد، مسار التصحيح كتحويل مُثبت، وحوكمة الإعفاء ورادار المالك (2026-12-29)
- **السلوك والضوابط:**
  1. **ملف تتبع العجز الموحّد (`GET /api/van-sales/admin/financial-ledger/:id/case` و`/delivery-reps/shortages/:id`):** يجمع في شاشة واحدة بيانات بند العجز، معادلة الكاش المفصولة عن التحويلات والآجل والمرتجعات (`buildShortageCashEquation`)، مستندات الرحلة (الفواتير والتحصيلات بقناة الدفع ومرجع التحويل وحالة مراجعته بعد استكمالها في `trip-admin-reads.service.ts`)، الخط الزمني الموحد للقيود والقرارات، ومؤشرات رقابية حيادية (`buildShortageGovernanceFlags`) مع روابط عكسية من دفتر المناديب وكشف الحساب والقيود اليومية.
  2. **مسار التصحيح كتحويل مُثبت وتعليق المراجعة (`POST .../correct-as-transfer` و`POST .../mark-under-review` + هجرة `2040000000395_van_shortage_traceability_and_resolutions.ts`):**
     - لا يحذف ولا يعدّل تاريخ أي قيد قديم أو دفعة أصلية.
     - يمنع تكرار مرجع التحويل (`normalized_transfer_ref`) عبر `van_shortage_resolutions` و`sales` و`customer_payments` ويفحص بصمة المرفق `SHA-256`، ويدعم التصحيح الجزئي وحساب المالك الشخصي (`3150 - جاري الشريك`) دون تلوث التسوية البنكية.
     - في حالة العجز المُعفى، يرحّل قيدين مترابطين ذرياً عبر `PostRepShortageTransferCorrectionSlice`: عكس الإعفاء (`rep_shortage_waiver_reversal` مع احترام السنة المالية المفتوحة مقابل المقفلة `7100`/`3200`) + إثبات التحويل (`rep_shortage_transfer_settlement` + سطر `treasury_transactions` مطابق عند استهداف البنك/المحفظة للحفاظ على `TREASURY_GL_RECONCILIATION`).
     - عند التصحيح لبند بحالة `pushed_to_payroll`، يلغي استقطاع `hr_employee_adjustments` المعلق تلقائياً (أو يثبت رصيد رد للمندوب إذا صُرف المسير) بقراءة SQL دون استيراد `modules/hr`.
  3. **حوكمة الإعفاء وسد الثغرات وتقرير الرقابة (`GET .../waivers-audit`):** فرض حد أدنى لسبب الإعفاء (`>= 6` أحرف)، وسقف مالي للمشرف غير المالك (`van_waiver_max_supervisor_amount` افتراضياً `500`)، ورصد تصفية الرمز المشترك (`settled_by IS NULL`)، وتفعيل خيار حساب `7220` للإعفاءات الجديدة (`van_waiver_use_dedicated_account`)، وإرسال تنبيه فوري عبر `OwnerAlertPort.enqueueVanRadar` للإعفاءات الكبيرة والاعتماد المنفرد وتصحيحات التحويل، مع مودال `WaiversAuditModal`.
- **مصادر التنفيذ والاختبار:** `backend/src/database/migrations/2040000000395_van_shortage_traceability_and_resolutions.ts`، `backend/src/modules/accounting/services/van-and-delivery-posting/post-rep-shortage-transfer-correction.slice.ts`، `backend/src/modules/delivery-reps/{engines/van-shortage-case.engine.ts,engines/van-shortage-correction.engine.ts,engines/van-shortage-correction.engine.spec.ts,services/van-rep-financial-ledger/van-shortage-case.service.ts,services/van-rep-financial-ledger/van-shortage-correction.service.ts,services/van-rep-financial-ledger/rep-waiver-cluster.slice.ts,services/van-rep-financial-ledger/settle-rep-financial-item.slice.ts,van-sales-admin.controller.ts}`، `frontend/src/features/delivery-reps/{pages/VanShortageCasePage.tsx,hooks/useVanShortageCase.ts,components/van-financial-ledger/ShortageTransferCorrectionModal.tsx,components/van-financial-ledger/WaiversAuditModal.tsx,components/van-financial-ledger/ledger-settle-modal.tsx,components/van-financial-ledger/ledger-table.tsx,components/van-financial-ledger/ledger-badges.ts,routes.tsx}`، و`frontend/src/shared/lib/internal-code-labels.ts`.
- **حالة التحقق (2026-12-29، فرع `feat/account-ledger-shortage-traceability`):** اجتياز اختبارات المحركات الوحدوية (`account-ledger.engine.spec.ts` و`van-shortage-correction.engine.spec.ts`) وتحديث `docs/maps/` و`docs/DB_TABLE_IMPACT.md`؛ وبناء الإنتاج ومصفوفة الحراس الشاملة مؤجلة لـ GitHub CI عند أمر المستخدم.
- **مجالات مرتبطة:** دفتر حركات الحساب وبحث القيود وتفصيل `7200` في [ACCOUNTING_CAPABILITIES.md](ACCOUNTING_CAPABILITIES.md#cap-account-ledger-drilldown-and-journal-search-2026-12-29).

<a id="cap-van-ux-cards-reports-and-system-copy-2026-12-29"></a>
### تنبيه المرتجعات المعلقة المسبق، تطوير كروت البضاعة وتقارير الفان، وتوحيد صياغة رسائل النظام (2026-12-29)
- **السلوك والحدود:**
  1. **تنبيه المرتجعات والاستبدالات المعلقة في «مخزن السيارة والجرد» (خيار أ):** يعيد `listVehicleStock` حقل `pendingApprovals: { returns, swaps }` من نفس مصدر الحقيقة `countPendingRepApprovals`، وتعرض الواجهة (`VehicleStockPanel`) شريط تنبيه استباقي فوق الجدول مع زر مباشر للانتقال إلى تبويب «المرتجعات والتالف» قبل محاولة الإرجاع، مع اختصار رسائل الرفض في `assert-no-pending-trip-approvals.slice.ts` وإزالة الأعداد الصفرية.
  2. **إعادة تصميم عرض الأصناف في «مخزن السيارة والجرد» و«إذن التحميل»:** تحويل جدول مخزن السيارة الواسع إلى شبكة كروت مضغوطة ومتوازنة (`VehicleStockTable`: 3 كروت/صف في التصفح، و2 كروت/صف في الجرد والإرجاع) لوضع الاسم والكمية والقيمة وعناصر الإدخال جنباً إلى جنب دون تشتيت بصري؛ وترقية كروت أصناف إذن التحميل (`LoadRequisitionProductList`) بتكبير اسم الصنف والسعر وشارة المتاح مع توحيد حجم أزرار إضافة الوحدات (`minWidth: 94px, height: 30px`) وإلغاء التمدد العشوائي لـ 100%.
  3. **تحسين واجهة «تقارير التوزيع والفان» (`/inventory/van-sales/reports`):** ضبط فلاتر `ReportsFilters` و`TabInnerFilters` بأحجام أفقية متناسقة، تحويل `ExceptionsStrip` لشريط تنبيهات مضغوط، وتثبيت وزن خط التبويبات (`fontWeight: 600` و`transition: 'none'`) مع الالتزام التام بثابت `INV-VAN-REPORTS-TABLE-FIT`.
  4. **توحيد وتبسيط رسائل النظام (باك إند + فرونت إند + `ar.json`):** إعادة صياغة الرسائل العامية والمطوّلة في موديول الفان وبقية موديولات النظام إلى لغة عربية مؤسسية فصحى ومختصرة وواضحة للمشرفين والمديرين دون تغيير أي كود خطأ برمجي (`err.code`).
- **مصادر التنفيذ:** `backend/src/modules/delivery-reps/{services/van-trip-lifecycle/assert-no-pending-trip-approvals.slice.ts,services/van-vehicle-stock-admin.service.ts,services/van-field-sales/van-smart-discount-gate.helper.ts,services/van-late-discount.service.ts,services/van-payment-reversal.service.ts,services/van-returns/*,services/van-customer-location.helper.ts,rep-target/rep-balances.slice.ts,van-trip-reconciliation/evaluate-settlement-governance.slice.ts}`، `backend/src/modules/{accounting/services/van-and-delivery-posting/post-van-field-return.slice.ts,sales/services/sales-edit-and-cancel/update-sale.service.ts,users/users-branch-grant.helper.ts}`، `frontend/src/features/delivery-reps/{components/van-load-requisitions/*,components/load-requisition/LoadRequisitionProductList.tsx,components/van-reports/*,components/*,pages/*,utils/*}`، `frontend/src/features/{auth,inventory,products,settings}`، `frontend/src/shared/{components/import-workbench.utils.ts,system/compact-first-run-setup-prompt.tsx}`، و`frontend/src/locales/ar.json`.
- **الاختبارات والحالة (2026-12-29، فرع `feat/van-reports-ux-and-copy-polish`):** نجاح الاختبارات الحرجة في الباك إند (`van-vehicle-stock-admin.spec.ts`، `van-settle-pending-approvals-gate.spec.ts`، `van-reports-v1.spec.ts`)، واختبارات الواجهة المتأثرة (Vitest)، وفحص Prettier وESLint و`qa:architecture` و`maps:check`.

<a id="cap-van-deferred-count-cumulative-admin-2026-12-28"></a>
### تطابق الجرد الصباحي التراكمي لشاشة المشرف مع محرك الاعتماد (2026-12-28)
- **السلوك والحدود:** عند وجود جرد صباحي معلّق واحد أو أكثر على سيارة مندوب، يعيد `listVehicleStock` في حقل `pendingDeferredCount.items` الاتحاد التراكمي لكل لقطات الرحلات غير المحسومة مع كافة الأصناف غير الصفرية الحالية على السيارة بالرصيد الدفتري الحي (`expectedQty = 0` للأصناف المباعة بالكامل)، مطابقاً تماماً لقائمة التحقق في `resolveDeferredStockCount`؛ مما يمنع تعثر `VAN_DEFERRED_COUNT_INCOMPLETE` عند تحميل أو بيع بضاعة بعد تأجيل الجرد. وتطبّق الواجهة (`buildVehicleStockRows`) نفس الدمج التراكمي كحماية إضافية، وتُظهر تحذير مزامنة الأوفلاين قبل «إرجاع الكل» متى وُجدت رحلة مفتوحة (حتى مع جرد معلق)، وتعرض إجمالي المعدود الفعلي في نافذة التأكيد دون التراجع للرصيد الدفتري عند عدّ صفر، مع شريط إرشادي بزر `مطابقة الكل للدفتري` عند الانتقال لوضع الإرجاع قبل إكمال العدّ، وتوحيد اختيار طريقة صرف العمولة في `SettleCommissionModal` عبر `CustomSelect`.
- **مصادر التنفيذ:** `backend/src/modules/delivery-reps/services/van-vehicle-stock-admin.service.ts`، `frontend/src/features/delivery-reps/components/van-load-requisitions/{vehicle-stock-panel.tsx,vehicle-stock/vehicle-stock-types.ts,vehicle-stock/VehicleStockConfirmDialog.tsx}`، `frontend/src/features/delivery-reps/components/van-targets/SettleCommissionModal.tsx`.
- **الاختبارات والحالة (2026-12-28، فرع `fix/van-deferred-count-cumulative`):** اختبار PGlite تنفيذي حقيقي في `backend/test/critical/van-vehicle-stock-admin.spec.ts` (دمج لقطتي رحلتين معلقتين + صنف محمّل لاحقاً + تمرير الناتج مباشرة إلى `resolveDeferredStockCount`) واختبارات `frontend/src/features/delivery-reps/components/van-load-requisitions/vehicle-stock-panel.spec.tsx` و`VanRepTargetsAdminTab.spec.tsx`.

<a id="cap-van-admin-ui-ux-overhaul-2026-12-28"></a>
### تحديث تجربة المستخدم وواجهات مركز إدارة الفان والمناديب (Frontend UI/UX — 2026-12-28)
- **السلوك والحدود (واجهة فقط — بدون تعديل باك إند أو حسابات):**
  1. **التشغيل اليومي (`tab=requisitions`, `tab=vehicle_stock`, `tab=trips`, `tab=van_transfers`):**
     - إزالة شريط التبويبات الفرعي المكرر داخل `VanLoadRequisitionsAdminTab.tsx` (مستوى فرعي واحد فقط تحت «التشغيل اليومي») ونقل «مناقلات سيارات الفان» إلى تبويب منظم `van_transfers` مع الإبقاء على التوافق الخلفي لـ `?section=transfers`.
     - إعادة تصميم `VehicleStockPanel` بالكامل بمكونات مجزأة (`vehicle-stock/*`): كروت سيارات مضغوطة بشارات حالة (`جرد معلق` / `عهدة مفتوحة` / `فارغة`)، شريط تحكم موحد (بحث بالصنف/الباركود + فلتر الكل/به فرق/محدد للإرجاع + أوضاع `تصفح | جرد | إرجاع للمخزن` + زر تحميل إضافي يُعطَّل تلقائياً مع وجود جرد معلق)، جدول منظم بجميع خانات الأرقام عبر `DecimalTextInput` و`parseDecimalInput`، فتح تلقائي لوضع الجرد عند وجود جرد صباحي معلق مع تنبيه واضح وزر `مطابقة الكل للدفتري`، وشريط قرارات سفلي ثابت (Sticky Footer) ونافذة تأكيد مختصرة بالمخزن المستلم والإجماليات.
     - اختصار إحصائيات `VanTripsTab` إلى صف واحد من 4 كروت للرحلات المفتوحة مع زر قابل للطي/التوسيع (`عرض ملخص إغلاق اليوم وإجماليات كل الرحلات`) مخفي افتراضياً، وتنظيم نافذة تفاصيل الرحلة (`VanTripDetailsModal`) إلى تبويبين (`فواتير المبيعات` | `زيارات المحطات` مع فلتر سريع `الكل / بها بيع / بدون بيع` وشارة خريطة مضغوطة بدلاً من سطر الإحداثيات الطويل).
  2. **الرقابة والميدان (`tab=routes_kpis`, `tab=visits_tracking`, `tab=customer_locations`):**
     - تحويل فلاتر التاريخ والمناديب والحالات في `routes-kpi-date-filters.tsx` و`routes-kpi-visits.tsx` إلى شريط أفقي مضغوط، وتخفيف تبويبات المستوى الثالث (`routes-kpi-section-tabs.tsx`) إلى شريط سفلي خفيف (underline)، وتحويل `routes-kpi-debt-by-rep.tsx` إلى جدول منظم مع ترقيم صفحات (`VanPaginationBar`).
     - إصلاح كسر شريط الفلاتر وزر التحديث في `VanVisitsTrackingAdminTab.tsx` عبر صفين منظمين ومنع تكسير عداد الزيارات (`whiteSpace: 'nowrap'`).
     - إعادة تصميم `VanCustomerLocationAdminTab.tsx` كجدول منظم بشارات حالة ورابط خريطة مباشر وترقيم صفحات مع شريط بحث وفلاتر أفقي واحد.
  3. **التوحيد وإلغاء التكرار (`tab=promotions`, `tab=targets`, `tab=drivers`, `/inventory/transfers`, `/delivery-reps`):**
     - توحيد فلاتر `PromotionsFilterBar` في سطر أفقي واحد؛ وإزالة كروت المندوبين الطائرة فوق جدول `VanRepTargetsAdminTab` ودمج أشرطة إنجاز (المبيعات/التحصيل/الزيارات) داخل الجدول نفسه مع ترقية خانات مودالات التارجت والعمولة إلى `DecimalTextInput`.
     - نقل زر `+ إضافة مندوب فان جديد` من `AdminHeader` إلى شريط أدوات جدول `AdminDrivers`؛ وتعريب شارات حالة التحويلات في `/inventory/transfers` عبر `transfer-status.ts`؛ وإزالة التبويبات المكررة في `DeliveryRepsPage` (وضع الفان) واستبدالها بروابط توجيه لمركز إدارة الفان مع الحفاظ على إعادة التوجيه للروابط القديمة.
- **حدود معروفة تحتاج دعماً من الباك إند مستقبلاً (غير محايل عليها في الفرونت):** حفظ جرد مستقل لسيارة بدون جرد صباحي معلق؛ تضمين `barcode` و`unitName` وعلم المرتجعات الميدانية المعلقة ضمن حمولة `listVehicleStock`؛ اختيار مخزن استلام مخصص في `resolveVehicleStockCount`.
- **مصادر التنفيذ:** `frontend/src/features/delivery-reps/{components/van-load-requisitions/vehicle-stock/*,components/van-trips/*,components/van-targets/*,components/van-customer-location/*,components/van-routes-kpi/*,components/van-promotions/promotions-filter-bar.tsx,components/VanTransfersAdminTab.tsx,components/VanPaginationBar.tsx,components/VanTripsTab.tsx,components/VanTripVisitsSection.tsx,components/VanVisitsTrackingAdminTab.tsx,components/VanCustomerLocationAdminTab.tsx,components/VanRepTargetsAdminTab.tsx,components/VanLoadRequisitionsAdminTab.tsx,pages/DeliveryRepsPage.tsx,pages/VanSalesAdminManagementPage.tsx,pages/van-admin/*}` و`frontend/src/features/inventory/{lib/transfer-status.ts,components/sections/TransferMonitorCard.tsx,lib/inventory-documents.ts,hooks/useInventoryWorkspaceSectionActions.ts}`.
- **الاختبارات والحالة (2026-12-28، فرع `feat/van-daily-ops-ux-batch1`):** نجاح `typecheck`، وفحص ESLint بصفر أخطاء على الملفات المعدلة، وجميع بوابات `qa:functional`, `qa:api`, `qa:contracts`, `qa:routes`, `qa:composition`, `qa:architecture`, `qa:perf`، و12 ملف اختبار Vitest متأثر (50 حالة اختبار).

<a id="cap-van-settings-no-overwrite"></a>
### شاشتا الإعدادات لا تكتبان قيماً قديمة فوق بعضهما (2026-12-26)
- الشاشة العامة ونافذة إعدادات الفان ترسلان من مفاتيح الفان (`van*`) وخصم النقدي ما تغيّر فقط: `dropUnchangedVanSettings` في `frontend/src/features/settings/lib/van-settings-changes.ts`. مفاتيح الجرد والكاش الأعمى الثلاثة تُرسل معاً، و`vanSalesModuleEnabled` يُرسل دائماً من الشاشة العامة.
- كل حفظ يبطل كاش الشاشة الأخرى. مفتاح فان جديد في النافذة يضاف في `delivery-reps/utils/van-settings-draft.ts`.
- لم يتغير: السيرفر يحفظ المفاتيح المرسلة فقط، وباقي مفاتيح الإعدادات العامة تُرسل كلها كما كانت.

<a id="cap-van-phone-pricing-parity"></a>
### تسعير هاتف المندوب يطابق السيرفر (2026-12-26)
- **السلوك:** السلة وشاشة الدفع تسعّران بقواعد كاتب البيع: شريحة العميل (قطاعي/جملة/نصف جملة/آجل)، ثم قائمة الأسعار (قاعدة الصنف ثم خصم القائمة الافتراضي، ومع وجود قائمة لا تُطبق العروض)، وإلا أفضل عرض سارٍ بساعة السيرفر. البيع الآجل والجزئي بسعر الآجل للفاتورة كلها أونلاين وأوفلاين، مع سطر يوضح الفرق للمندوب؛ البطاقة والمحافظ بسعر النقدي. مبلغ يساوي إجمالي النقدي أو يتجاوزه بيع نقدي كامل؛ ولو كان إجمالي الآجل أقل من النقدي، يُمنع تأكيد مبلغ يغطي الآجل ولا يبلغ النقدي. حساب السيرفر لم يتغير.
- **التوافق:** رد الرحلة النشطة يضيف `baseRetailPrice` و`halfWholesalePrice` و`offers[]` والحقول القديمة بقيمها؛ صنف بلا `offers` (سيرفر أو snapshot قديم) يُسعَّر على `retailPrice`، ونصف الجملة بلا سعر شريحته على القطاعي، والحقول الفارغة أو النصية لا تنتج صفراً ولا NaN.
- **حدود معروفة:** قاعدة الفئة في قائمة الأسعار لا يطبقها كاتب البيع فيتجاهلها الهاتف عمداً؛ لكن قوائم `markup_cost` يحوّل `get-active-trip` قاعدة الفئة فيها إلى سعر صنف. سعر أو عرض تغيّر أثناء الأوفلاين، وطلبات pre-sales، و`VanSaleNewInvoiceModal` خارج هذه القدرة.
- **المصادر:** `fe/utils/van-line-price.utils.ts`، `fe/pages/van-sales-mobile/useVanCartPricing.ts`، `dr/services/van-trip-lifecycle/van-offer-payload.helper.ts`.
- **الاختبارات:** ملف الحالات `backend/test/fixtures/van-line-price-cases.json` يقرؤه `van-line-price.utils.spec.ts` و`van-price-list-wiring.spec.ts` (بيع حقيقي)، و`useVanSale.credit-pricing.spec.tsx`، وحالة التوافق في `van-active-trip-rep-data-hygiene.spec.ts`.

<a id="cap-van-maps-visits-gps-tables-root-fix"></a>
### إصلاحات جذرية للخريطة والزيارات وGPS وجداول الإدارة وأزرار الموبايل (2026-12-25)
- **السلوك والحدود:**
  1. **خريطة بلاطات OSM تفاعلية بدون `<iframe>`:** استبدال تضمين `iframe` في `VanOsmMap.tsx` بخريطة بلاطات OpenStreetMap حقيقية عبر `<img>` (مسموح بها ضمن `img-src https:` دون اعتماد على `ZS_APPLY_NGINX`) مع بديل Carto، خط مسار SVG بأسهم اتجاه، ودبابيس مرقمة تفاعلية، مفعّلة في شاشتَي «التتبع والميدان» و«خطوط السير والرقابة».
  2. **فتح/ربط الزيارة عند البيع، وراثة GPS، وحماية `has_sale`:** أي بيع ميداني يربط الزيارة المفتوحة (بما فيها `trip_id IS NULL`) أو يفتح صف `van_store_visits` حقيقي بإحداثياته ومدة الوصول للبيع (`visitStartedAt`)، ويرث إحداثيات الزيارة المفتوحة عند فشل التقاط GPS وقت الدفع؛ كما يحفظ `checkOutVisit({})` حالة `has_sale` و`has_collection` السابقة بدلاً من مسحها. التقطت الواجهة GPS بمنهج منخفض الدقة أولاً (متوافق مع `INV-VAN-GPS-SUNMI-LOW-ACCURACY-FIRST`) ثم عالي الدقة ثم إحداثيات الزيارة النشطة ثم الكاش الذاكري/المحلي مع سبب عربي وحيد صادق عند الغياب الفعلي.
  3. **إظهار مواقع العملاء المتعلمة:** `getSupervisorCustomerRoutes` يعيد `gpsLat`/`gpsLng`/`gpsLocationSource`/`gpsObservationCount`، و`getCustomerLocationState` يقرأ `COALESCE(obs.trip_id, vfv.trip_id)`.
  4. **الجداول والتبويبات وتواريخ التحويلات وأزرار الموبايل:** إصلاح تقطيع عمود خط السير (`routes-kpi-scheduling.tsx`)، وإعادة توزيع `<colgroup>` والتفاف رؤوس `th` في تقارير الفان، وإضافة `overflowX: 'auto'` لكل جداول إدارة الفان، وإلغاء قص تبويبات الإدارة بنقط (`admin-nav-tabs.tsx`)، وتوحيد تواريخ التحويلات والمشاهدات بـ `formatVanDateTime` بتوقيت الشركة بدون ثوانٍ، وتوسيع قاعدة التفاف أزرار الموبايل لتشمل الأزرار ذات النص المباشر والـ `span` الداخلي.
- **مصادر التنفيذ:** `backend/src/modules/delivery-reps/services/{van-field-sales/van-visit-sale-link.helper.ts,van-field-sales/execute-field-sale-internal.ts,van-field-execution/van-field-execution-visits.slice.ts,van-field-execution/van-field-execution-history.slice.ts,van-trip-lifecycle/trip-admin-reads.service.ts,van-routes/van-routes-supervisor.slice.ts,van-customer-location.helper.ts}` و`frontend/src/features/delivery-reps/{components/VanOsmMap.tsx,utils/van-gps-cache.ts,pages/van-admin/admin-nav-tabs.tsx,components/van-reports/,components/van-routes-kpi/,components/VanTransferReviewAdminTab.tsx,components/VanCustomerLocationAdminTab.tsx,pages/van-sales-mobile/}` و`frontend/src/styles/partials/global-responsive-foundation.css`.
- **الاختبارات والحالة (2026-12-25):** فحوص وحدة وتكامل PGlite + Vitest (`VanOsmMap.spec.tsx`, `van-gps-cache.spec.ts`, `VanAdminReviewTabs.spec.tsx`, `van-admin-layout-defects.spec.tsx`, `button-overflow.spec.ts`, `van-offline-payload-parity.spec.ts`, `van-import-visits-map-defects.spec.ts`, `rep-driver-writes-ownership-m16.spec.ts`, `clock-p7-offer-van-day.spec.ts`, `van-visits-tracking-collections.spec.ts`).

<a id="cap-wholesale-van-wave1-hardening"></a>
### تحصين الموجة الأولى الحرجة لنمط الجملة والفان (Wholesale Van Mode Wave 1 Critical Hardening — 2026-12-02)
- **السلوك والحدود:**
  1. **منع الازدواج المالي في الأستاذ العام ودرج الكاشير (Fix #1):** مبيعات الكاشير النقدية (`sales.van_trip_id`) وتحصيلات الكاشير النقدية (`customer_payments.van_trip_id`) المسندة لرحلة فان مفتوحة تبقى في عهدة المندوب (`1130` بلا شريك + `collection_status = 'prepaid_by_rep'` دون سطر خزينة فوري ودون احتسابها في متوقع الدرج) حتى تصفية الرحلة (`postVanTripSettlement`) فتُقيد في `1110` مرة واحدة فقط؛ وإلغاء فاتورة نقدية غير مصفاة على رحلة مفتوحة لا يخصم من درج الكاشير.
  2. **إلغاء تعثر `OPEN_SHIFT_REQUIRED` لمركبات الفان والمنشآت بدون P10 (Fix #2):** ربط المركبات الجديدة بالفرع النشط الافتراضي عند غياب `branchId`، وتوسيع البحث عن الوردية المفتوحة عبر فرع المستودع المصدري أو أي وردية مفتوحة بالمنشأة للمركبات القديمة (`branch_id IS NULL`)، والسماح بتوريد خزينة مباشر محصن ضد التكرار (`reference_type = 'van_trip'`) حصراً لمنشآت `wholesale_van` غير المفعّل لها `cashDrawer` عبر استثناء P10، مع الإبقاء على الرفض المغلق لبقية الأنشطة.
  3. **إصلاح شاشة تصفية المندوب من الموبايل ومفتاح المشرف والترجمة (Fix #3):** فتح جرد الفان تلقائياً عند وجود رصيد، ومنع إرسال تصفية بجرد ناقص، وإلزام رمز/كلمة مرور المشرف (`maxLength={64}` في `settle-submit.tsx` و`VanCheckoutPinAlert.tsx`)، وفصل مفاتيح الترجمة المتصادمة (`perDayLabel`/`perDayDue`/`perDayPlaceholder`/`nightStockApprovalLabel`).
  4. **دقة محرك التقسيم اليومي للتسوية (Fix #4):** استبعاد الفواتير الملغاة، وقنوات الدفع غير النقدية (`instapay`/`card`/`bank`/`wallet`)، والمرتجعات غير المعتمدة، واحتساب الساق النقدي الفعلي للفواتير المختلطة (`mixed`) من `sale_payments`، وطرح مصروفات الرحلة (`van_trip_expenses`) من المتوقع اليومي والكلي.
  5. **إغلاق وتسوية الرحلات المفتوحة من شاشة الإدارة (Fix #5):** إثراء `getTripDetailsForAdmin` ببيانات `dayBuckets` و`totalExpenses` و`expectedCash` و`submittedPerDayCash` و`costPrice`، وإضافة نافذة `AdminSettleTripModal.tsx` وزر «تسوية وإغلاق» في `VanTripsTab.tsx` (بأزرار عداد RTL قياسية `[+] الكمية [-]`).
  6. **إغلاق ثغرات العزل والصلاحيات والتفاف F12 (Fix #7):** حظر المندوب المرتبط (`403`) عن حذف/أرشفة الأصناف ومجموعات الموديلات وقوائم الأسعار (`PriceListsService` + `PermissionsGuard` على `PriceListsController`) وعن الإجراءات الإدارية/التسوية الذاتية وقراءة مناديب آخرين في `DeliveryRepsService` (مع إخفاء أزرار الإدارة في `DeliveryRepsPage`/`DeliveryRepsList`)، وعزل قوائم وعمليات العملاء (`PartnersService`) والمبيعات (`SalesQueryService`) للمندوب غير المشرف دون المساس بكاشير التجزئة غير المرتبط بمندوب.
  7. **إلغاء رمز المشرف عن البيع الآجل للعميل الجديد وتصفية اليومية (أمر المستخدم 2026-12-03، INV-VAN-REP-SELF-SETTLE-NO-PIN):** المندوب يبيع آجلاً لعميل جديد وحده دون PIN (أُزيل البوابة من مودال البيع `VanSaleCheckoutModal.tsx` وتنبيه الـ PIN `VanCheckoutPinAlert.tsx`، ومن الباك إند: رميتا `NEW_CUSTOMER_CREDIT_REQUIRES_SUPERVISOR_PIN` في `execute-field-sale-internal.ts` ورفض محرك سقف الائتمان للعميل المُنشأ ميدانياً في `evaluate-credit-limit-check.slice.ts`)، ويصفّي يوميته وحده دون PIN (أُزيل حقل الـ PIN وبوابته من `settle-submit.tsx` و`VanSettleTab.tsx`، والباك إند لا يقرأ PIN في `settleTrip` على مسار المندوب). يبقى PIN المشرف مطلوباً لتجاوز سقف الخصم (5%)، وللبونص العيني، وللدفع بالبطاقة/إنستاباي/المحفظة، ولتجاوز الجيوفنس، ولتجاوز سقف الائتمان، وللبيع الآجل لعميل نقدي مسجل (صمام 6)؛ والعجز يبقى معلقاً حتى يقرره المشرف بعد الإغلاق.
- **مصادر التنفيذ:**
  - الباك إند: `backend/src/common/utils/rep-linked-user.util.ts`، `backend/src/modules/sales/services/create-sale/{create-sale-types.ts,insert-sale-and-stock.ts,finalize-sale.ts}`، `backend/src/modules/sales/services/sales-edit-and-cancel/cancel-sale.service.ts`، `backend/src/modules/sales/services/sales-query.service.ts`، `backend/src/modules/sales/controllers/price-lists.controller.ts`، `backend/src/modules/sales/services/price-lists.service.ts`، `backend/src/modules/accounting/services/sales-returns-posting/post-sale.ts`، `backend/src/modules/accounting/services/purchases-treasury-posting/post-customer-payment-expense.ts`، `backend/src/modules/purchases/services/purchases-write-customer-payments.service.ts`، `backend/src/modules/cash-drawer/helpers/shift-customer-collections.helper.ts`، `backend/src/modules/delivery-reps/van-settlement-split.engine.ts`، `backend/src/modules/delivery-reps/delivery-reps.service.ts`، `backend/src/modules/delivery-reps/services/van-fleet/van-fleet-vehicles.slice.ts`، `backend/src/modules/delivery-reps/services/van-trip-lifecycle/{settle-trip.service.ts,settlement-helpers.service.ts,submit-settlement.service.ts,trip-admin-reads.service.ts}`، `backend/src/modules/catalog/services/{catalog-product-write.service.ts,catalog-product-archive.service.ts,catalog-product-fashion.service.ts}`، `backend/src/modules/partners/partners/{customer-listing.slice.ts,customer-crud.slice.ts,customer-addresses-pos.slice.ts,customer-delivery-profile.slice.ts}`.
  - الفرونت إند: `frontend/src/features/delivery-reps/components/{AdminSettleTripModal.tsx,VanTripsTab.tsx,VanSettleTab.tsx}`، `frontend/src/features/delivery-reps/components/van-settle/{use-stock-audit.ts,settle-submit.tsx,cash-counting.tsx}`، `frontend/src/features/delivery-reps/components/van-sale-checkout/VanCheckoutPinAlert.tsx`، `frontend/src/features/delivery-reps/api/van-sales/{van-sales-types-c.ts,van-sales-admin-trips.ts}`، `frontend/src/features/delivery-reps/pages/DeliveryRepsPage.tsx`، `frontend/src/shared/components/delivery-reps/DeliveryRepsList.tsx`، `frontend/src/locales/{ar.json,en.json}`.
- **الاختبارات والحالة (2026-12-02، على قاعدة `7fcd0f9c`):** أُضيفت حالات اختبار تنفيذية حقيقية على PGlite داخل `pos-sale-trip-attribution.spec.ts` و`pos-collection-trip-attribution.spec.ts` و`rep-cash-remittance-shift.spec.ts` و`van-settle-daily-split.spec.ts` و`rep-product-edit-gate-f12.spec.ts`؛ **التشغيل الفعلي للبناء والاختبارات والحراس مؤجل لخطوة التحقق والتسليم بناءً على سياسة التنفيذ.**
- **مجالات مرتبطة:** [التقارير والتحليلات — مرتجعات الفان المعتمدة](REPORTS_CAPABILITIES.md#cap-van-field-returns-in-reports) · [المحاسبة والخزينة والقيود](ACCOUNTING_CAPABILITIES.md) · [المبيعات ونقاط البيع](SALES_CAPABILITIES.md) · [الأصناف](CATALOG_CAPABILITIES.md).

<a id="cap-van-reports-v1"></a>
### تقارير التوزيع والفان V1 (Van Distribution Reports V1 — 2026-12-21)
- **السلوك والحدود:** صفحة واحدة داخل مركز الفان مرتبطة من التقارير العامة عند تفعيل الموديول، بفلاتر فترة (تُحل في الخادم بتوقيت المنشأة وبداية أسبوع قابلة للضبط) ومندوب ومخزن عند تعدده وعربية وفرع، وشريط استثناءات، وخمسة كروت، وجدول مناديب بثمانية أعمدة وإجمالي مطابق، وخمسة تبويبات (بيع، تحصيل آجل فقط، مرتجع، زيارات، رحلات وتسوية مع عهدة بضاعة العربية)، وتصدير Excel وطباعة بنفس الفلاتر. صافي البيع شامل الضريبة مع سطر ثابت قبل الضريبة، وتقسيمة الدفع المجزأ من سطر حساب العميل فقط مع بند تقسيمة غير مثبتة، والكاش المتوقع من عدّاد الرحلة ناقص المصروفات مع مستحق للمندوب، والعجز والزيادة منفصلان دائمًا لرحلات الفترة المسوّاة — بيوم الشغل (business_day لا تاريخ التسوية/الإغلاق؛ قرار المالك 2026-12-22) دون شرط على حالة صف العجز، والزيارات مفرّدة مندوب وعميل ويوم بتصنيف بيع أو تحصيل فقط أو سلبية دون نسبة تغطية خط. المحاسب بصلاحية التقارير يقرأ فقط ولا يعتمد مرتجعًا. إصلاح ضريبة مرتجع الفان في التقارير العامة تذكرة مستقلة خارج V1.
- **مصادر التنفيذ:** `backend/src/modules/delivery-reps/van-reports/` و`frontend/src/features/delivery-reps/pages/van-reports/` و`frontend/src/features/delivery-reps/api/van-reports.api.ts`.
- **الاختبارات والحالة (2026-12-21، أساس ef0958c60، بلا commit أو push بعد):** `backend/test/critical/van-reports-v1.spec.ts` تسع حالات قبول؛ أضيفت حالة عاشرة 2026-12-22 (عجز رحلة فُتحت يومًا وسُوّيت في اليوم التالي يظهر بيوم الشغل بعد التسوية ولا يظهر قبلها، مع تسمية الكارت)؛ نتائج البوابات في تقرير التسليم لمحمود قبل أي دفع.

## فهرس الأقسام المنقولة

- [قدرة: العزل الشامل بين حسابات المناديب للعميل المشترك وتفصيل إجمالي المشرف والمالك (Rep-to-Rep Customer Account & Collection Isolation — VAN-12) — ✅ مفعّلة ومحروسة (أكتوبر 2026)](#cap-020)
- [قدرة: منظومة التحصين الهجومي الشامل لكافة أنماط التوزيع الميداني (Van Sales Exhaustive Adversarial Governance) — ✅ مفعّلة ومحروسة 100% (أكتوبر 2026)](#cap-021)
- [قدرة: بوابة الفحص الإلزامي للـ GPS ومنع بدء الزيارات أو البيع الميداني عند إغلاق الموقع (Mandatory GPS Visit Gate & Action Enforcement) — ✅ مفعّلة ومحروسة 100% (أكتوبر 2026)](#cap-022)
- [قدرة: جدولة زيارات العملاء وتخصيص المناديب المتعددين وجداول الأيام المستقلة (Multi-Rep Assignment & Rep-Specific Itinerary Schedules) — ✅ مفعّلة ومحروسة 100% (أكتوبر 2026)](#cap-023)
- [قدرة: منظومة صلاحيات وضوابط المناديب في الميدان (Field Rep Permissions & Operational Governance) — ✅ مفعّلة ومحروسة 100% (أكتوبر 2026)](#cap-024)
- [قدرة: المركز المالي الموحد لتسويات وعجوزات وبونص مناديب التوزيع والربط بمسير الرواتب (Van Rep Financial Ledger, Shortages Settlement Hub & HR Payroll Bridge) — ✅ مفعّلة ومكتملة 100% (أكتوبر 2026)](#cap-025)
- [36. مبيعات وتوزيع سيارات الفان الميدانية وأسطول الشركة (Van Sales & Fleet Management) 🚚📦](#cap-061)
- [54. مركز البوابات الموحد وإدارة السائقين ومبيعات الفان الميدانية (Portals Hub & Driver Portal & Van Sales Navigation)](#cap-079)
- [175. منظومة توزيع الفان وجملة السلع الاستهلاكية السريعة الميدانية وإدارة وصيانة أسطول المركبات (Wholesale Van Sales & FMCG Route Distribution & Fleet Maintenance)](#cap-206)
- [قدرة: منظومة أذونات تحميل سيارات الفان الموحدة والإسناد المباشر بدون بوب اب (Unified Van Load Requisitions & Direct Dispatch Engine)](#cap-207)
- [قدرة: محرك الطباعة الحرارية 80 مم لفواتير الفان سيلز الميدانية والمشاركة اللحظية (POS 80mm Thermal Receipt & Instant WhatsApp Sharing)](#cap-208)
- [قدرة: نظام تخصيص وتوزيع خطوط السير والمناديب للمشرف (Supervisor Route & Rep Assignment System)](#cap-209)
- [189. منظومة تعبئة أذونات التحميل الميداني ووحدات التوزيع المتعددة (Van Sales Load Requisition Multi-Unit Packaging Standard)](#cap-223)
- [234. الترقية المؤسسية المتكاملة لقطاع الفان وتوزيع الجملة (Wholesale & Van Distribution Enterprise Enhancements)](#cap-278)
- [235. رادار مكافحة الشبهات والتلاعب لمناديب التوزيع وعزل مديونيات العملاء المشتركين (Van Sales Fraud Radar & Multi-Rep Isolated Balances)](#cap-279)
- [236. محرك العروض الترويجية الشرائحية المركبة والتحسين الرياضي لمسارات السير (FMCG Tiered Promotions & TSP Route Optimization)](#cap-280)
- [237. جناح التنفيذ الميداني لمبيعات الفان والتسويق التجاري والطباعة الحرارية وتتبع الزيارات ومعدل الضرب (FMCG Van Sales Execution, Trade Marketing, Direct Bluetooth ESC/POS & Live Fleet Supervisor)](#cap-281)
- [238. جناح السوق المصري المتخصص لشركات التوزيع وسيارات الفان FMCG (Egyptian FMCG Van Sales Suite: InstaPay Segregation, Digital Signature on Glass, Live Target Booster & Field Damaged Goods Swap)](#cap-282)
- [239. حوكمة خطوط السير متعددة المناديب، صلاحيات المناديب الميدانية، وتخصيص إلزامية رمز المشرف (PIN) لتصفية الورديات من الإعدادات](#cap-283)
- [240. المركز المالي وكشف حساب المناديب والربط الآلي مع مسير الرواتب (Rep Financial Ledger, Variance Settlement Hub & HR Payroll Bridge)](#cap-284)
- [241. درع الحماية اللحظي ومنع تكرار الفواتير والتحصيلات في مبيعات الفان الميدانية (Van Sales Concurrency, Deduplication & Idempotency Shield)](#cap-285)
- [242. جناح المشاركة الفورية عبر واتساب لفواتير الميدان وكشوف حسابات العملاء (Van Sales Direct WhatsApp Sharing & One-Click Statement Dispatch)](#cap-286)
- [243. حوكمة أذونات شحن البضاعة ومنع تكرار الطلبات المعلقة مع استرجاع الأصناف ودعم الشحن الإضافي (Van Single Pending Requisition Governance, Cancellation Recovery & Supplementary Load Support)](#cap-287)

## السجل المنقول من الفهرس المركزي

الأرقام القديمة محفوظة كمرجع تاريخي وقد تتكرر؛ المعرّفات `cap-*` فريدة وثابتة. التكرار السابق لا يعني وجود ميزتين.

<a id="cap-020"></a>
<!-- migrated:cap-020:start -->
### قدرة: العزل الشامل بين حسابات المناديب للعميل المشترك وتفصيل إجمالي المشرف والمالك (Rep-to-Rep Customer Account & Collection Isolation — VAN-12) — ✅ مفعّلة ومحروسة (أكتوبر 2026)
- **عزل أرصدة العملاء لكل مندوب (`aggregateCustomerBalancesByRep` & `resolveIsolatedRepCustomerBalance`):** عند تعامل أكثر من مندوب مبيعات مع نفس المحل أو المنفذ (مثل «محل البركة» كود `0002` — مندوب 1 له `500 ج.م` ومندوب 2 له `2,000 ج.م`)، يفصل محرك العزل في `rep-target.engine.ts` و `van-common.util.ts` (`getCustomerRepBalancesMap`) حركات الأستاذ المساعد (`customer_ledger`) حسب كل مندوب (`COALESCE(vt.rep_id, s.delivery_rep_id, vfr.rep_id)`).
- **بوابة المندوب (`getActiveTrip` و `getDriverTodayItinerary` و `createDriverCustomer`):** يرى كل مندوب حصراً مديونيته المعزولة لدى المحل (`repBalance`: مندوب 1 يرى `500 ج.م` فقط ومندوب 2 يرى `2,000 ج.م` فقط)، مع دعم التعيين المتعدد للمناديب على نفس المحل (`assigned_rep_ids`) دون مسح تعيين المندوب الآخر.
- **عزل التحصيل الميداني (`recordFieldCollection` & `validateIsolatedRepCollection`):** يمنع النظام أي مندوب من تحصيل مبلغ يتجاوز مديونيته المعزولة لدى العميل المشترك (`REP_ISOLATED_BALANCE_EXCEEDED`) لمنع تداخل حسابات وعهد المناديب، ويعيد إيصال التحصيل الرصيد السابق والجديد الخاص بعهدة المندوب (`repPreviousBalance` / `repNewBalance`).
- **عزل الفواتير والمرتجعات الميدانية (`getCustomerEligibleSales` & `submitFieldReturn`):** تقتصر الفواتير المتاحة للمرتجع في بوابة المندوب على فواتير المندوب نفسه فقط مع حظر إرجاع أصناف على فاتورة مندوب آخر (`SALE_REP_MISMATCH`).
- **رؤية المشرف وصاحب المكان الشاملة والمفصلة (`VanRoutesKpiAdminTab.tsx` و `CustomersRegisterCard.tsx` و `CustomerEditorCard.tsx`):** عند بحث المشرف أو المالك باسم المحل («البركة») أو بكوده (`0002` / `C-0002`) في شاشة خطوط السير أو شاشة العملاء، يظهر إجمالي مديونية المحل للمنشأة (`2,500 ج.م`) وتحته شارات تفصيلية واضحة بحساب كل مندوب على حدة (`مندوب 1: 500.00 ج.م` | `مندوب 2: 2,000.00 ج.م`).


<!-- migrated:cap-020:end -->

<a id="cap-021"></a>
<!-- migrated:cap-021:start -->
### قدرة: منظومة التحصين الهجومي الشامل لكافة أنماط التوزيع الميداني (Van Sales Exhaustive Adversarial Governance) — ✅ مفعّلة ومحروسة 100% (أكتوبر 2026)
- **محرك تدقيق وحوكمة المرتجعات الميدانية (`evaluateFieldReturnGovernance`):** محرك نقي 100% يغلق كافة ثغرات المرتجعات الميدانية:
  1. حظر تضخيم كمية المرتجع فوق الكمية المباعة (`RETURN_QTY_EXCEEDS_SOLD`).
  2. حظر تكرار المرتجع التراكمي (تتبع المرتجع التراكمي عبر سندات المرتجع السابقة ومنع استنزاف السطر المباع).
  3. حظر التلاعب بسعر المرتجع فوق سعر البيع الصافي بعد الخصم (`RETURN_PRICE_EXCEEDS_NET`).
  4. حظر المرتجع العابر للعملاء (`SALE_CUSTOMER_MISMATCH`) أو المرتجع العابر للمناديب على فواتير زميل آخر (`SALE_REP_MISMATCH`).
  5. حظر الأصناف الوهمية غير المدرجة بالفاتورة الأصلية (`ITEM_NOT_IN_SALE`).
  6. حظر المرتجعات غير المربوطة بفاتورة دون سابقة مبيعات لهذا المندوب مع العميل (`NO_REP_SALES_HISTORY_FOR_RETURN`).
  7. حظر الصرف النقدي الفوري للمرتجع إذا تجاوز النقدية المحصلة فعلياً بالرحلة (`INSUFFICIENT_REP_CASH_FOR_REFUND`).
- **حوكمة التحصيل الميداني الجزئي والكلي (`validateIsolatedRepCollection`):** يدعم السداد الجزئي للديون، والتصفية الكاملة، ويمنع منعاً باتاً استيلاء أي مندوب على مديونية زميل آخر لنفس العميل المشترك (`REP_ISOLATED_BALANCE_EXCEEDED`).
- **حوكمة خطوط السير والزيارات السلبية والإيجابية (`evaluateItineraryVisitRules`):**
  1. مطابقة يوم الزيارة المجدول بالعربية والإنجليزية (`isScheduledToday`) وتمييز الزيارات العارضة خارج الخط.
  2. تدقيق أسباب الزيارة السلبية الستة المعتمدة تشغيلياً (`no_cash`, `shop_closed`, `sufficient_stock`, `item_unavailable`, `postponed`, `other`) وحظر الأسباب غير المعتمدة.
  3. كشف الزيارات السلبية المتكررة (3 زيارات متتالية) وتصعيد تنبيه فوري لمشرف المبيعات للتحقيق في أسباب تعطل المنفذ.
  4. درع مكافحة الزيارات الوهمية الجغرافية (Ghost Visits) بربط الزيارة بنطاق 300 متر من إحداثيات الدكان المسجلة.
- **فرز وتوزيع أذونات التحميل الصباحية آلياً عبر المستودعات (`splitRequisitionByWarehouse`):** تقسيم أصناف إذن التحميل آلياً حسب المستودع المصدري وإصدار أذونات منفصلة لكل مستودع مع المحافظة على الترقيم القياسي (`REQ-YYMMDD-XXXX`).
- **شهادة إخلاء الطرف وإيصال التوريد الحراري 80mm (`buildVanSettlementThermalReceiptHtml` & `formatVanSettlementSummaryText`):** تدقيق فروق النقدية بالمليم (عجز/فائض/مطابق)، احتساب فروق الجرد الفعلي لبضاعة السيارة بالتكلفة، وإصدار إيصال حراري رسمي ورسائل واتساب موثقة.
- **إصلاح استخراج إحداثيات Google Maps من روابط الاتجاهات (`extractCoordinatesFromCustomerLocation`):** دعم كامل لمعاملات المسارات والاتجاهات (`destination` و `saddr`) لمنع تخطي فحص النطاق الجغرافي عند مشاركة العميل لموقعه عبر روابط الاتجاهات بواتساب.
- **الحراسة الآلية المستمرة والتدقيق الجنائي (30 سيناريو اختراق):** تغطية 100% بكافة الملفات الثلاثة `van-sales-adversarial-sabotage.spec.ts` و `van-sales-deep-adversarial-all-modes.spec.ts` و `van-sales-claude-audit.spec.ts` ضمن حراس النظام (`test:critical`).



<!-- migrated:cap-021:end -->

<a id="cap-022"></a>
<!-- migrated:cap-022:start -->
### قدرة: بوابة الفحص الإلزامي للـ GPS ومنع بدء الزيارات أو البيع الميداني عند إغلاق الموقع (Mandatory GPS Visit Gate & Action Enforcement) — ✅ مفعّلة ومحروسة 100% (أكتوبر 2026)
- **بوابة فحص الـ GPS الصارمة (`VanGpsMandatoryModal`):** منع بدء أي زيارة ميدانية لعميل في خط السير، أو إصدار فاتورة بيع جديدة، أو تسجيل مرتجع، أو تحصيل نقدية، أو جرد رف، أو استبيان، أو استبدال توالف إلا بعد التحقق الفعلي من فتح وتشغيل خدمة الـ GPS والتقاط إحداثيات المتجر (`latitude`, `longitude`).
- **نافذة التوجيه المؤسسية المانعة (`VanGpsMandatoryModal.tsx`):** في حال إغلاق الـ GPS في الهاتف أو رفض صلاحية المتصفح، تظهر نافذة قياسية تمنع إتمام الإجراء وتوضح للمندوب خطوات التفعيل السريعة مع زر «إعادة الفحص والتقاط الموقع الآن» لإعادة المحاولة فور تشغيله دون تعطيل أو قفل البرنامج ككل.
- **التوثيق اللحظي للزيارة مع الإحداثيات (`checkInVisit` & `activeVisit`):** توثيق إحداثيات الوصول لحظياً وتخزينها في جلسة الزيارة النشطة وإرسالها لخادم المنظومة مع مطابقتها بالنطاق الجغرافي للعميل عبر `FmcgVisitExecutionEngine` وتسجيل أي شبهة تباعد عبر `VanFraudRadarService`.
- **ملفات الكود المعتمدة:** `frontend/src/features/delivery-reps/components/VanGpsMandatoryModal.tsx`، `frontend/src/features/delivery-reps/components/VanItineraryTab.tsx`، `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`، `backend/src/modules/delivery-reps/fmcg-visit-execution.engine.ts`.


<!-- migrated:cap-022:end -->

<a id="cap-023"></a>
<!-- migrated:cap-023:start -->
### قدرة: جدولة زيارات العملاء وتخصيص المناديب المتعددين وجداول الأيام المستقلة (Multi-Rep Assignment & Rep-Specific Itinerary Schedules) — ✅ مفعّلة ومحروسة 100% (أكتوبر 2026)
- **محرك توحيد وقفل أيام الزيارات (`van-routes-schedule.util.ts`):** محرك موحد للتعامل مع أيام الأسبوع وتطبيع الاختلافات الإملائية بالهمزة (مثل `الإثنين` / `الاثنين` / `الاتنين`، `الأربعاء` / `الاربعاء`، `الجمعة` / `الجمعه`) وربطها بالمفتاح القانوني الموحد (`sunday` .. `saturday`) ومراعاة التوقيت المحلي المصري (`Africa/Cairo`) لمنع أي انزياح زمني مع توقيت UTC.
- **تخصيص العميل لأكثر من مندوب وجدولة أيام مستقلة لكل مندوب (`metadata.rep_schedules`):** تمكين تعيين أكثر من مندوب لنفس المحل (مثل: مندوب الألبان يزوره الأحد ومندوب الجاف يزوره الخميس)، بحيث يظهر المحل في خط سير كل مندوب في الأيام المخصصة له حصراً، مع دعم التعيين الموحد لجميع المناديب في نفس الأيام عند الرغبة.
- **إعادة هيكلة وتطوير بطاقة تعديل العميل المؤسسية (`CustomerEditorCard.tsx`):**
  - توسيع النافذة إلى العرض القياسي (`900px`) وإلغاء الزر الأحمر الطافي العشوائي ونقله لفوتر الإجراءات السفلي المحمي بـ `ActionConfirmDialog`.
  - تقسيم الشاشة إلى 3 أقسام رصينة: (1) بيانات المحل والاتصال، (2) السياسة المالية والائتمانية مع تفصيل مديونية المناديب المعزولة، (3) التوزيع الميداني وخط السير وتعيين المناديب مع مفتاح التبديل الذكي بين الجدول الموحد وجداول المناديب المستقلة.
- **التزامن الكامل بين صيغة المفرد والجمع (`visit_day` و `visit_days` و `rep_schedules`):** مزامنة الحقول لحظياً في الباك إند (`partners.service.ts`، `van-sales.service.ts`، `van-routes.service.ts`، `rep-target.engine.ts`).
- **فلترة خط السير الصارمة بحسب اليوم (`customerMatchesDay` في `VanItineraryTab.tsx`):** استبعاد أي عميل غير مجدول لليوم الحالي استبعاداً صارماً، واستيفاء اليوم الفعلي للمندوب بناءً على جدول المناديب المستقل أو الجدول العام.
- **حارس الاختبارات الصارم (`van-customer-schedule-itinerary.spec.ts`):** اختبارات وحدة تنفيذية تثبت التطبيع الإملائي، ومطابقة الأيام، وتمايز جداول المناديب المتعددين لنفس المحل بدقة 100%.
- **ملفات الكود المعتمدة:** `backend/src/modules/delivery-reps/van-routes-schedule.util.ts`، `backend/src/modules/delivery-reps/services/van-routes.service.ts`، `backend/src/modules/delivery-reps/rep-target.engine.ts`، `backend/src/modules/delivery-reps/van-sales.service.ts`، `backend/src/modules/partners/partners.service.ts`، `frontend/src/features/customers/components/CustomerVisitDaysPicker.tsx`، `frontend/src/features/customers/components/CustomerEditorCard.tsx`، `frontend/src/features/customers/pages/CustomersPage.tsx`، `backend/test/critical/van-customer-schedule-itinerary.spec.ts`.


<!-- migrated:cap-023:end -->

<a id="cap-024"></a>
<!-- migrated:cap-024:start -->
### قدرة: منظومة صلاحيات وضوابط المناديب في الميدان (Field Rep Permissions & Operational Governance) — ✅ مفعّلة ومحروسة 100% (أكتوبر 2026)
- **قاعدة بيانات مهيكلة لصلاحيات المناديب (`delivery_representatives.permissions`):** هجرة قاعدة البيانات رقم `2040000000224` لإضافة عمود `permissions JSONB` و `metadata JSONB` لجدول المناديب.
- **لوحة تحكم الصلاحيات الميدانية في نافذة المندوب (`UpsertDeliveryRepModal.tsx`):** إضافة قسم رصين يتيح لصاحب العمل والمشرف ضبط صلاحيات المندوب:
  1. `can_edit_routes`: تعديل خطوط السير وأيام الزيارات (افتراضياً: معطل - محجوز للإدارة والمشرفين لمنع التلاعب بالجغرافيا).
  2. `can_add_customers`: تسجيل محلات جديدة في الميدان (افتراضياً: مفعل).
  3. `require_gps_on_visit`: إلزامية فتح الـ GPS لبدء وتأكيد الزيارات (افتراضياً: مفعل).
  4. `can_collect_cash`: تحصيل دفعات نقدية وإصدار سندات قبض (افتراضياً: مفعل).
  5. `can_sell_over_credit_limit`: تجاوز سقف المديونية للمحل (افتراضياً: معطل).
  6. `can_give_discount`: منح خصومات نقدية على الفاتورة مع تحديد الحد الأقصى للخصم (`max_discount_percent`).
- **التكامل مع جلسة المندوب:** إرجاع الصلاحيات فور تسجيل دخول المندوب `driverLogin` لتطبيق القيود التشغيلية على تطبيق الهاتف لحظياً.
- **معمارية النافذة ثنائية الأعمدة بدون سكرول (Zero-Scroll 2-Column Responsive Layout):** إعادة هندسة نافذة إضافة وتعديل المندوب (`UpsertDeliveryRepModal.tsx`) وفق دستور ملاءمة الشاشات من 14 إلى 32 بوصة (Zero-Scroll Standard):
  - توسيع النافذة إلى `min(1060px, 96vw)` وتقسيم البيانات إلى عمودين متوازيين متزنين (الأيمن: طبيعة العمل، البيانات الأساسية، الهوية والضمان؛ الأيسر: المركبة والأسطول، شبكة الصلاحيات الست الميدانية).
  - دمج شارة وزر حالة الحساب (نشط / موقوف) داخل شريط الترويسة الرئيسي بجوار العنوان، مما وفر ~65 بكسل رأسية وقضى تماماً على السكرول الخارجي على شاشات اللابتوب الصغيرة 14 بوصة فما فوق.
  - إحكام ارتفاع الحقول (`32px`) والأزرار التشغيلية (`34px`) لضمان ظهور كافة الخيارات وأزرار الحفظ والإلغاء في شاشة واحدة متكاملة دون تحريك الفأرة.
- **ملفات الكود المعتمدة:** `backend/src/database/migrations/2040000000224_delivery_rep_permissions_and_metadata.ts`، `backend/src/database/database.types.ts`، `backend/src/modules/delivery-reps/delivery-reps.service.ts`، `backend/src/modules/delivery-reps/dto/upsert-delivery-rep.dto.ts`، `frontend/src/shared/api/delivery-reps.api.ts`، `frontend/src/shared/components/delivery-reps/UpsertDeliveryRepModal.tsx`.


<!-- migrated:cap-024:end -->

<a id="cap-025"></a>
<!-- migrated:cap-025:start -->
### قدرة: المركز المالي الموحد لتسويات وعجوزات وبونص مناديب التوزيع والربط بمسير الرواتب (Van Rep Financial Ledger, Shortages Settlement Hub & HR Payroll Bridge) — ✅ مفعّلة ومكتملة 100% (أكتوبر 2026)
- **قاعدة بيانات مهيكلة لحركات وذمم مناديب التوزيع (`van_rep_financial_settlements`):** هجرة قاعدة البيانات رقم `2040000000225` لإنشاء جدول التسويات الموحد مع ربطه بالمنشأة (`tenant_id`), المندوب (`rep_id`), الرحلة (`trip_id`), ونوع الحركة (`cash_shortage`, `stock_shortage`, `cash_overage`, `commission`, `bonus`, `cash_reimbursement`), وحالة التسوية (`pending`, `settled`, `waived`, `pushed_to_payroll`).
- **المزامنة والترحيل التلقائي من تصفية الرحلات (`settleTrip`):** عند إغلاق رحلة التوزيع وظهور عجز كاش أو عجز بضاعة محمل على المندوب، يتم تقييده آلياً كبند عجز مالي معلق في كشف حساب المندوب.
- **إثبات السداد النقدي بالخزينة وسندات القبض الرسمية:** تسجيل السداد النقدي بنقرة واحدة وإصدار سند قبض موحد بالصيغة القياسية الدستورية (`REC-YYMMDD-XXXX`).
- **الإعفاء والتسوية الإدارية المبررة:** تسجيل الإعفاء الإداري المعتمد من الإدارة مع تدوين المبررات دون خصمه أو مطالبة المندوب به.
- **الربط المباشر مع مسير الرواتب والأجور (HR Payroll Bridge):** ترحيل العجوزات المعلقة دفعة واحدة كاستقطاعات رسمية في مسير الشهر المحدد (`targetMonth`), مع الربط الآلي أو اليدوي لملف الموظف المقابل في الموارد البشرية (`hr_employees`).
- **نافذة الربط الذكي بموظف HR بنقرة واحدة (`linkingRep`):** إمكانية ربط أي مندوب توزيع بملف موظف HR أو فك الارتباط من خلال نافذة تفاعلية منبثقة وسريعة مع قراءة قائمة موظفي الموارد البشرية النشطين.
- **تبويب لوحة القيادة في سطرين متوازيين (6x2 Balanced Grid):** تقسيم كافة تابات إدارة مبيعات الفان الـ 12 إلى سطرين متناسقين (6 تابات في كل سطر) لمنع انضغاط النصوص مع الالتزام الصارم بدستور ثبات الخط (`Zero Font-Shift Standard`).
- **ملفات الكود المعتمدة:** `backend/src/database/migrations/2040000000225_van_rep_financial_ledger_and_settlements.ts`، `backend/src/database/database.types.ts`، `backend/src/modules/delivery-reps/van-sales.service.ts`، `backend/src/modules/delivery-reps/van-sales.controller.ts`، `frontend/src/features/delivery-reps/api/van-sales.api.ts`، `frontend/src/features/delivery-reps/components/VanFinancialLedgerAdminTab.tsx`، `frontend/src/features/delivery-reps/pages/VanSalesAdminManagementPage.tsx`.

---


<!-- migrated:cap-025:end -->

<a id="cap-061"></a>
<!-- migrated:cap-061:start -->
## 36. مبيعات وتوزيع سيارات الفان الميدانية وأسطول الشركة (Van Sales & Fleet Management) 🚚📦
* **حالة الوحدة العامة:** 🟢 مكتمل 100%
* **مسارات الكود:**
  * **الباك إند والخدمات:** `backend/src/modules/delivery-reps/van-sales.service.ts`, `backend/src/modules/delivery-reps/van-sales.controller.ts`, `backend/src/modules/delivery-reps/rep-target.engine.ts`, `backend/src/modules/delivery-reps/delivery-reps.service.ts`, `backend/src/modules/delivery-reps/delivery-reps.controller.ts`, `backend/src/database/migrations/2040000000045_van_sales_and_mobile_stock.ts`, `backend/src/database/migrations/2040000000153_fleet_vehicles_and_shift_assignments.ts`, `backend/src/database/migrations/2040000000155_van_sales_target_returns_and_requisitions.ts`, `backend/src/database/migrations/2040000000160_sync_fleet_vehicle_drivers_and_reps.ts`
  * **الاختبارات الحرجة:** `backend/test/critical/rep-target-engine.spec.ts`
  * **الفرونت إند والواجهات:** `frontend/src/features/delivery-reps/api/van-sales.api.ts`, `frontend/src/features/delivery-reps/pages/VanSalesAdminManagementPage.tsx`, `frontend/src/features/delivery-reps/components/VanTripsTab.tsx`, `frontend/src/features/delivery-reps/components/VanLoadRequisitionsAdminTab.tsx`, `frontend/src/features/delivery-reps/components/VanFieldReturnsAdminTab.tsx`, `frontend/src/features/delivery-reps/components/VanRepTargetsAdminTab.tsx`, `frontend/src/features/delivery-reps/components/FleetVehiclesTab.tsx`, `frontend/src/features/delivery-reps/components/DriverLoadRequisitionModal.tsx`, `frontend/src/features/delivery-reps/components/VanInventoryTab.tsx`, `frontend/src/features/delivery-reps/components/VanSaleTab.tsx`, `frontend/src/features/delivery-reps/components/VanCollectionTab.tsx`, `frontend/src/features/delivery-reps/components/UpsertFleetVehicleModal.tsx`, `frontend/src/features/delivery-reps/components/AssignDriverModal.tsx`, `frontend/src/shared/components/delivery-reps/UpsertDeliveryRepModal.tsx`, `frontend/src/shared/components/delivery-reps/DeliveryRepsList.tsx`, `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`
* **الجداول في قاعدة البيانات:** `fleet_vehicles`, `fleet_vehicle_drivers`, `van_sales_trips`, `van_load_requisitions`, `van_field_returns`, `delivery_rep_targets`, `delivery_representatives`, `stock_locations`, `product_location_stock`, `sales`, `sale_items`, `customer_ledger`, `customer_payments`

| الميزة التفصيلية | الحالة | نسبة الإنجاز | ملفات التنفيذ الأساسية | الشرح وملاحظات العمل |
| :--- | :---: | :---: | :--- | :--- |
| **أسطول سيارات الشركة وربط المستودع المتنقل (Company Fleet Vehicles)** | 🟢 | 100% | `fleet_vehicles`, `van-sales.service.ts`, `UpsertFleetVehicleModal.tsx` | سجل كامل لأسطول سيارات الشركة يشمل: رقم اللوحة، الموديل، النوع، الشاسيه، قراءة العداد، الوقود، وتاريخ انتهاء الرخصة، مع التوليد الآلي لموقع مخزني متنقل (`van_stock`) لكل سيارة. |
| **تخصيص السائق والوردية وقراءة العداد والمزامنة الشاملة (Driver & Shift Assignment & Unified Fleet Sync)** | 🟢 | 100% | `fleet_vehicles`, `fleet_vehicle_drivers`, `van_sales_trips`, `AssignDriverModal.tsx`, `van-sales.service.ts`, `delivery-reps.service.ts`, `2040000000160_sync_fleet_vehicle_drivers_and_reps.ts` | إسناد السائق للمركبة وتحديد اسم الوردية ومواعيدها، وتتبع قراءة عداد الكيلومترات عند فتح الرحلة وعند إغلاقها (`start_odometer`, `end_odometer`) لكشف الاستهلاك ومعدل الوقود.<br/>**المزامنة الحية الشاملة وحل تعارض اللوحات (هجرة 160):** ربط نافذة تخصيص السائق والورديات بالمنظومة بالكامل؛ حيث تنعكس لوحة السيارة والمستودع المتنقل فوراً على بيانات المندوب (`delivery_representatives`) سواء كان سائقاً أساسياً أو مخصصاً لوردية صباحية/مسائية في `fleet_vehicle_drivers`. مع تطبيق استعلام ديناميكي ذكي (`COALESCE`) في قائمة المناديب وأذونات التحميل يقرأ اللوحة من الوردية أولاً ثم السائق المعين ثم السجل المباشر، وتحديث الكاش تلقائياً بدون إعادة تحميل الصفحة. |
| **التمييز الموحد لنوع المندوب (Rep Type Differentiation)** | 🟢 | 100% | `UpsertDeliveryRepModal.tsx`, `delivery-reps.service.ts` | نافذة موحدة شاملة تطبق مبدأ المصدر الموحد (Rule 11) تتيح التحديد الصريح بين: طيار دليفري (`delivery`)، مندوب توزيع فان (`van`)، أو مندوب شامل (`both`). |
| **مركز إدارة ومتابعة الفان سداسي التبويبات (6-Tab Van Sales Hub)** | 🟢 | 100% | `VanSalesAdminManagementPage.tsx` | شاشة إدارة متكاملة 1280px بـ 6 تبويبات سريعة: 1) رحلات وورديات التوزيع، 2) أذونات تحميل الصباح، 3) مرتجعات البيع الميداني، 4) تارجت ومستهدفات المناديب، 5) أسطول سيارات الشركة، 6) مناديب وسائقي الفان، مع عدادات حية للطلبات والمرتجعات المعلقة. |
| **أذونات تحميل الصباح وسير عمل الصرف والاعتماد وحفظ المسودة التلقائي (Morning Load Requisitions & Auto-Draft Engine)** | 🟢 | 100% | `van_load_requisitions`, `DriverNewLoadRequisitionView.tsx`, `VanLoadRequisitionsAdminTab.tsx`, `useDriverLoadRequisition.ts`, `use-form-draft.ts`, `van-sales.service.ts` | دورة عمل مؤسسية ومكون شامل موحد (`DriverNewLoadRequisitionView.tsx`) يعمل عند المندوب والمشرف: إنشاء طلب التحميل، مراجعة الإدارة ومطابقة الكميات مع رصيد المستودع الفعلي، أو الإسناد والصرف الإداري الفوري بنقرة واحدة وتحميل السيارة وبدء الرحلة.<br/>**محرك حفظ المسودات التلقائي (Auto-Draft):** ربط الشاشة بمحرك `useFormDraft` لحفظ الأصناف والكميات والمستودع والملاحظات والمندوب لحظياً في التخزين المحلي، وحظر مسح المسودة مطلقاً عند التنقل بين الصفحات أو إغلاق التبويب، واسترجاعها تلقائياً مع مزامنة حية للأرصدة والأسعار المحدثة، وحظر التفريغ إلا عند الصرف الناجح أو النقر الصريح على "حذف المسودة" وتأكيدها. |
| **مرتجع البيع الميداني مع اشتراط موافقة الإدارة (Admin-Approved Field Returns)** | 🟢 | 100% | `van_field_returns`, `VanCollectionTab.tsx`, `VanFieldReturnsAdminTab.tsx`, `van-sales.service.ts`, `accounting-posting.service.ts` | تسجيل المرتجع بحالة معلقة (`pending_approval`) دون أثر مالي حتى تتم مراجعته من الإدارة، لكن البضاعة غير التالفة تدخل مخزون العربية القابل للبيع فوراً كحركة مؤقتة (`van_sale_return_provisional`، تُحسب في عهدة العربية وتكلفة landed/WAC) لأنها موجودة فعلياً في العربية. عند الاعتماد (`approve`) لا تتحرك البضاعة مرة ثانية؛ تُسوّى الفلوس والقيد المحاسبي العاكس (إيراد وتكلفة بضاعة مباعة) ويُعاد مزج متوسط التكلفة بكمية المخزون الحالية وقت الاعتماد. الرفض المسبب (`reject`) يعكس الحركة المؤقتة، ويرفض صراحة (409) لو البضاعة اتباعت خلاص. طرق الرد: كاش من العهدة، خصم من مديونية العميل، أو «رصيد في حساب العميل» (`account`) المتاح دائماً بموافقة العميل والمشرف — يخصم من المديونية (1130) أولاً والباقي رصيد متجر (2150/`store_credit_balance`) والرصيد لا ينزل تحت الصفر. معاينة الاعتماد للمشرف تعرض مديونية العميل قبل/قيمة المرتجع/بعد.<br/>**تحصين سبتمبر 2026 (نفس يوم البناء):** مسار قديم (`recordFieldReturn` عبر `POST /returns`) كان لسه شغالاً **جنب** المسار الجديد على نفس بوابة المندوب — أي طلب مباشر له كان يسجّل المرتجع فوراً بلا أي موافقة، فيلتف كلياً على الميزة. أُزيل نهائياً (لا الخدمة ولا المسار). وكان فحص السعر الصافي مقابل الفاتورة موجوداً بلا أي سقف على الكمية — مندوب يقدر يرد أكتر من المباع، أو نفس الكمية مرتين عبر طلبين منفصلين. صار محسوباً بدالة مشتركة (`المباع ناقص كل مرتجع سابق pending أو معتمد`) وترفض أي تجاوز. وكان الاعتماد يحدّث المخزون وحساب العميل فقط بلا أي قيد محاسبي — صار يستدعي `postVanFieldReturn` (عكس إيراد + عكس تكلفة بضاعة مباعة بتكلفة الصنف الفعلية لا بسعر الرد). هجرة 156، جناح `test/e2e/van-field-returns.e2e.ts`. |
| **أسباب المرتجع القياسية المؤسسية (Standardized Return Reasons)** | 🟢 | 100% | `van_field_returns`, `VanCollectionTab.tsx`, `VanFieldReturnsAdminTab.tsx` | تصنيف المرتجعات الميدانية إلى 6 أسباب معتمدة: بضاعة تالفة / كسر (`damaged`)، منتهية الصلاحية (`expired`)، عيب صناعة / تعبئة (`manufacturing_defect`)، بضاعة راكدة (`stagnant`)، خطأ في التوريد (`order_mismatch`)، ورغبة العميل (`customer_request`). |
| **التحقق الصارم من أسعار وكميات الفاتورة الأصلية (Invoice Price Verification)** | 🟢 | 100% | `van-sales.service.ts:getCustomerEligibleSales`, `VanCollectionTab.tsx` | استرجاع فواتير العميل مع احتساب السعر الصافي الفعلي بعد الخصم (`netUnitPrice = total / qty`) والتحقق من الكميات المتبقية القابلة للرد، لمنع المندوب من رد أي صنف بسعر أعلى مما دفعه العميل أو تجاوز الكمية المشتراة. |
| **محرك مستهدفات المبيعات واستبعاد الجمع والعطلات (Sales Target & Daily Quota Engine)** | 🟢 | 100% | `rep-target.engine.ts`, `rep-target-engine.spec.ts`, `VanRepTargetsAdminTab.tsx`, `VanSalesMobilePage.tsx` | محرك حسابي مستقل يحدد المستهدف الشهري، نسبة التحقيق الفعلية MTD، المتبقي، وحساب المستهدف اليومي الصافي المطلوب بقسمة المتبقي على أيام العمل المتبقية مع استبعاد أيام الجمعة والعطلات الرسمية آلياً. |
| **إحداثيات GPS الجغرافية على الفواتير والسندات وروابط Google Maps** | 🟢 | 100% | `sales`, `customer_ledger`, `van-sales.service.ts`, `VanTripsTab.tsx` | التقاط إحداثيات GPS لموقع المندوب الجغرافي لحظة إصدار فاتورة البيع ولحظة تحصيل السند النقدي، وعرض أزرار فتح الموقع المباشر على Google Maps في نافذة تفاصيل الرحلة بالإدارة. |
| **رؤية مخزون المستودع الرئيسي المتزامن (Main Warehouse vs Van Stock)** | 🟢 | 100% | `van-sales.service.ts:getActiveTrip`, `VanInventoryTab.tsx` | إظهار رصيد المستودع الرئيسي المتاح بجانب رصيد سيارة الفان لحظياً في شاشة جرد السيارة لمساعدة المندوب على معرفة توفر الأصناف بالمستودع الأم قبل طلبها أو بيعها. |
| **البيع النقدي والآجل وقيد المديونيات الميدانية** | 🟢 | 100% | `van-sales.service.ts`, `VanSaleTab.tsx` | دعم البيع النقدي والآجل لمحلات البقالة المسجلة بخط السير أو محلات جديدة تُسجل بالشارع، مع قيد المديونية فورياً في كشف حساب العميل والتقاط GPS. |
| **تحصيل ديون العملاء الميداني (Field Collections)** | 🟢 | 100% | `van-sales.service.ts`, `VanCollectionTab.tsx` | إمكانية استلام دفعات نقدية لسداد ديون قديمة، توليد سند قبض فوري، وتخفيض مديونية العميل في قاعدة البيانات لحظياً مع زيادة كاش الفان والتقاط GPS. |
| **تصفية اليومية الذكية وجرد الفان وتوريد الكاش (End-of-Day Settlement & Financial Ledger)** | 🟢 | 100% | `van-sales.service.ts`, `VanSettleTab.tsx`, `VanCollectionTab.tsx`, `migration: 164` | بيان تسوية محاسبي شامل وشفاف: تفصيل مبيعات الكاش والآجل، وسندات التحصيل النقدية، وتحديد طريقة رد المرتجع (كاش فوري من السيارة يخصم من كاش العهدة vs خصم من رصيد العميل الآجل)، وحساب صافي النقدية المتوقعة بدقة رياضية ومطابقتها مع الكاش الفعلي المعدود (مؤشرات كاش مطابق/عجز/زيادة)، واستكشاف فوري لحركة رحلة اليوم (فواتير البيع، سندات التحصيل، أذونات المرتجع، وكشف المخزون المتبقي) مع شبكة متجاوبة متوافقة مع الشاشات من 14 إلى 32 بوصة (`1280px`) وخيار تفريغ البضاعة المتبقية تلقائياً بنقرة واحدة. |
| **نمط نشاط تجارة وتوزيع الجملة وأسطول الفان (Wholesale & Van Profile)** | 🟢 | 100% | `industry-profiles.ts`, `trial-tenant-provisioning.service.ts`, `IndustryModeSelectorCard.tsx`, `settings.service.ts`, `SettingsMainForm.tsx`, `UpdateTenantPlanModal.tsx`, `app-shell.tsx`, `access.ts`, `migration: 167`, `migration: 168` | نمط نشاط قطاعي متكامل لشركات التوزيع وتجارة الجملة، يعطل تلقائياً نقاط البيع والكاشير الصامت (`posModuleEnabled: false`) لتصفية واجهة العمل، ويفعل أسطول الفان والمستودعات المتنقلة وإدارة المناديب (`delivery-reps`)، ويعيد ترتيب القائمة لتتصدر مبيعات وتوزيع الفان وإدارة المناديب والمخازن، مع المعالجة الشاملة لكافة صيغ المود وأسماء المنشآت بالسحابة (SaaS Admin Provisioning) وإتاحة اختيار نمط المنشأة والمود القطاعي مباشرة مع الباقة من نافذة إدارة المشتركين بالسحابة وحظر أي رجوع افتراضي للتجزئة العامة. |
| **سجل بيانات ومواقع عملاء التوزيع والمحلات (Distribution Customer Master Data & Dual Import Templates)** | 🟢 | 100% | `customer-profiles.ts`, `CustomerForm.tsx`, `CustomerEditorCard.tsx`, `CustomersRegisterCard.tsx`, `VanSaleTab.tsx`, `SettingsBackupImportSection.tsx`, `ImportWorkbench.tsx`, `settings-page.helpers.tsx`, `settings-import.service.ts` | منظومة متكاملة لبيانات المحلات ومنافذ التوزيع تشمل: كود المحل الفريد (`customer_code`)، خط السير والمسار (`route`)، الحي والمنطقة (`district`)، يوم وأيام الزيارة الأسبوعية (`visit_day` / `visit_days`)، ترتيب خط السير (`route_sequence`)، المندوب المسؤول المخصص (`assigned_rep_name` / `assigned_rep_id`)، فئة السعر (`price_tier`)، نوع النشاط (`category`)، ورابط خرائط Google Maps والـ GPS، مع ظهورها في جدول العملاء وبوابة المندوب الميدانية بالشارع.<br/>**قوالب استيراد العملاء المنفصلة (التجزئة vs الجملة وتوزيع الفان):** إتاحة خيارين صريحين لتحميل قوالب الاستيراد بضغطة زر: 1) «قالب تجزئة ونقدي» مبسط لعملاء القطاعي والمستهلكين، 2) «قالب جملة وتوزيع (فان)» شامل لكافة الحقول التشغيلية للفان مع أمثلة واقعية جاهزة للتعبئة، مع التعرف التلقائي الذكي على كافة مرادفات الأعمدة وحفظ وتحديث البيانات في `customers.metadata` دون فقدان أي بيانات سابقة. |
| **مركز صيانة الأسطول وتتبع الوقود والزيوت والرخص (Fleet Maintenance, Oil & Fuel Hub)** | 🟢 | 100% | `FleetVehiclesTab.tsx`, `OilChangeModal.tsx`, `FuelRefillModal.tsx`, `SendToMaintenanceModal.tsx`, `CompleteMaintenanceModal.tsx` | مركز صيانة ومتابعة شامل لأسطول المركبات: تتبع استهلاك الوقود وحساب معدل الاستهلاك (كم/لتر) والمسافة المقطوعة بين كل تفويلة وأخرى، وسجل غيارات الزيت وتحديد الكيلومترات (بفلتر وبدون فلتر) مع إشعارات استباقية للمدير والسائق، وتنبيهات انتهاء تراخيص المركبات قبل موعدها بـ 30 يوماً، ومتابعة المركبات بالورشة وإتمام الصيانة وتسجيل التكاليف وتحديث قراءة العداد فوراً. |
| **إثبات تسليم البضاعة بالكاميرا وعدادات الكراتين والقطع (Proof of Delivery Photo & Carton Counters)** | 🟢 | 100% | `VanSaleNewInvoiceModal.tsx`, `small-receipt-printer.ts`, `whatsapp.ts` | شريط عدادات صريح داخل فاتورة البيع الميداني يشمل: عدد البنود، إجمالي القطع، وإجمالي الكراتين (حساب آلي من سعة الكرتونة أو تعديل يدوي)، مع ميزة التقاط أو إرفاق صورة البضاعة المسلمة للمحل مباشرة عبر كاميرا الهاتف لإثبات التسليم وربطها بالفاتورة، وإدراج إجمالي الكراتين والقطع والبنود في الإيصال الحراري الصغير ورسالة الواتساب. |
| **مركز قيادة المندوب الدائم وبدء الرحلة المباشر (Driver Cockpit & Standalone Mobile Workspace)** | 🟢 | 100% | `VanSalesMobilePage.tsx`, `van-sales.service.ts`, `van-sales.api.ts` | ترقية شاشة المندوب الميدانية (`/van-sales`) لتصبح مركز قيادة تشغيلي دائم (Driver Cockpit) يتيح فحص حالة المركبة (اللوحة، العداد، الوقود، وتنبيهات الزيت والرخصة)، بدء الرحلة فوراً بالبضاعة المحملة بالفعل بالسيارة (`startTripMutation`)، وتصفح خط السير وبضاعة السيارة وسجلات الوقود وأذونات التحميل بحرية تامة دون اشتراط وجود رحلة نشطة مفتوحة، مع زر انتقال سريع للمشرف. |
| **سلاسة اختيار الأصناف ومنع قفز التبويبات الفجائي ودستور العدادات (Zero-Jumping Cart & RTL Stepper Standard)** | 🟢 | 100% | `VanInventoryTab.tsx`, `VanSaleTab.tsx`, `VanSalesMobilePage.tsx`, `VanLoadRequisitionsAdminTab.tsx`, `DriverLoadRequisitionModal.tsx` | القضاء التام على التنقل الفجائي المزعج بين التبويبات عند إضافة الأصناف في بوابة بيع الفان بالشارع: 1) داخل الفاتورة: إتاحة إضافة الأصناف مباشرة عبر قائمة منسدلة سريعة أو نافذة منتقي الأصناف المجمعة (`StandardDialog`) دون مغادرة الفاتورة، 2) داخل بضاعة السيارة: إضافة الأصناف وزيادة ونقصان الكميات بسلاسة مع البقاء في التبويب، وشريط سفلي عائم يوضح عدد الأصناف والقطع والإجمالي مع زر صريح للمتابعة عند الانتهاء.<br/>**دستور أزرار العدادات والكميات في الواجهات العربية (Strict RTL Stepper Standard):** اعتماد وتطبيق المعيار القياسي لكافة عدادات الكمية في النظام بحيث يكون زر الزائد (`+`) دائماً على اليمين وزر الناقص (`-`) دائماً على اليسار `[+] (الكمية) [-]` ليتوافق بدقة مع حركة العين والبدء الطبيعي للقراءة باللغة العربية RTL. |
| **الربط الفوري لعميل خط السير بفاتورة البيع (1-Click Itinerary to Sale Binding)** | 🟢 | 100% | `VanSalesMobilePage.tsx`, `VanItineraryTab.tsx`, `VanSaleTab.tsx`, `van-sales.service.ts` | الربط الفوري الشامل بين خط السير وفاتورة البيع الميداني: عند النقر على "+ إصدار فاتورة بيع" على أي محل أو عميل في خط السير (من بين كافة العملاء الـ 1000+)، ينتقل المندوب فوراً لتبويب الفاتورة مع تثبيت واختيار العميل تلقائياً في القائمة المنسدلة، وعرض بطاقة خضراء تأكيدية بارزة توضح اسم المحل، كود العميل، خط السير، المديونية الحالية، سقف الائتمان، ورابط خرائط جوجل، دون الحاجة للبحث عن اسمه يدوياً. |


---


<!-- migrated:cap-061:end -->

<a id="cap-079"></a>
<!-- migrated:cap-079:start -->
## 54. مركز البوابات الموحد وإدارة السائقين ومبيعات الفان الميدانية (Portals Hub & Driver Portal & Van Sales Navigation)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Clean Enterprise SaaS).
* **روابط وشاشات الوصول:** `/hub` (مركز البوابات الموحد)، `/driver` (بوابة السائقين والدليفري)، `/van-sales` (مبيعات سيارات الفان المتنقلة).
* **مسارات الكود الأساسية:**
  * **الفرونت إند (Frontend):** `frontend/src/features/portals/pages/PortalsHubPage.tsx`, `frontend/src/features/delivery-reps/pages/DriverPortalPage.tsx`, `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`
  * **الباك إند (Backend):** `backend/src/modules/delivery-reps/delivery-reps.service.ts`, `backend/src/modules/delivery-reps/driver-portal.controller.ts`, `backend/src/modules/delivery-reps/van-sales.controller.ts`
* **الميزات والقدرات المفعلة:**
  1. **مركز البوابات الشامل (`/hub`):** لوحة تجميع مركزية لكافة بوابات النظام الميدانية والخدمية (بوابة الموظف الذاتية، بصمة الموبايل، بوابة السائقين، مبيعات الفان، المتجر الإلكتروني، المطبخ والشاشات، الصيانة، إلخ) بتصميم مؤسسي نظيف ووصول مباشر.
  2. **معالجة حلقة التوجيه في سجل المتصفح (Safe History Navigation & Loop Elimination):** استبدال إعادة التوجيه التلقائي في شاشة مبيعات الفان (`VanSalesMobilePage`) من `navigate('/driver')` إلى `navigate('/driver', { replace: true })` عند عدم وجود جلسة سائق نشطة؛ مما يمنع حبس المستخدم في حلقة تكرار لانهائية (Redirect Loop Trap) عند الضغط على زر الرجوع (Back) في المتصفح، ويسمح بالرجوع الطبيعي والسلس فوراً لمركز البوابات `/hub` أو الصفحة السابقة.
  3. **روابط العودة المباشرة لمركز البوابات (Direct In-App Hub Links):** إضافة رابط عودة مباشر وواضح لمركز البوابات (`← العودة لمركز البوابات`) في ترويسة ونموذج تسجيل دخول السائقين (`DriverPortalPage`) وشاشة مبيعات الفان (`VanSalesMobilePage`)، مع تحويل كافة مسارات التنقل الداخلية إلى التنقل الأحادي (SPA Navigate) بدلاً من إعادة التحميل الكامل (`window.location.href`).
  4. **بوابة السائقين ومبيعات الفان المستقلة:** دعم تصفح الأوردرات المسندة للسائق، تأكيد التسليم والتحصيل، وتوزيع وبيع بضائع سيارات الفان مع المزامنة اللحظية مع المخازن والخزينة.
  5. **معيار مناطق الأمان للهواتف والنوتش (Mobile Safe-Area Insets Standard):** حماية الترويسات العلوية المثبتة (`<header sticky>`) في مركز البوابات الرقمية (`PortalsHubPage`)، وبورتال مبيعات الفان (`VanSalesMobilePage`)، وبوابة الموظفين (`EmployeePortalPage`)، وبوابة السائقين (`DriverPortalPage`) عبر خاصية `env(safe-area-inset-top, 0px)` المتوافقة مع `viewport-fit=cover`؛ مما يمنع نهائياً تداخل الساعة أو الكاميرا الأمامية أو النوتش (Notch / Dynamic Island) مع عناصر الهيدر على الهواتف الفعلية مع الحفاظ التلقائي على أبعادها الطبيعية على أجهزة الحواسب.
  6. **شريط الفلاتر الموحد فائق الانضغاط (Strict Single-Line Filter Pills):** جمع تبويبات تصفية البوابات الـ 5 (`الكل (10)`، `خدمة ذاتية`، `ميداني`، `صالة`، `إدارة`) على سطر أفقي واحد قطعي بدون أي سكرول وبدون التفاف لسطر ثانٍ عبر توزيع مرن متساوٍ (`flex: 1 1 0`, `minWidth: 0`) ومصطلحات تشغيلية مباشرة وموجزة.

---


<!-- migrated:cap-079:end -->

<a id="cap-206"></a>
<!-- migrated:cap-206:start -->
## 175. منظومة توزيع الفان وجملة السلع الاستهلاكية السريعة الميدانية وإدارة وصيانة أسطول المركبات (Wholesale Van Sales & FMCG Route Distribution & Fleet Maintenance)
* **حالة الوحدة / المعيار:** 🟢 مكتملة ومحكمة بنسبة 100% (27 سبتمبر 2026).
* **المعايير الهندسية والتشغيلية المعتمدة:**
  - هجرة قاعدة البيانات: `2040000000158_fleet_maintenance_visits_and_transfers.ts`.
  - معيار الترقيم الموحد للوثائق: `XFR-YYMMDD-XXXX` (مناقلات الشارع)، `VAN-YYMMDD-XXXX` (فواتير البيع)، `REQ-YYMMDD-XXXX` (أذونات التحميل).
  - الأمان المالي والمخزوني: مناقلات بضاعة الشارع تمر حصرياً عبر محرك النقل القانوني `moveVanStock` لضمان صحة القيود والأقفال القانونية في قاعدة البيانات.
  - سياسة حظر الإيموجيز الكرتونية والأيقونات غير المؤسسية (0 Emojis & Clean Enterprise SVG).
  - دستور ثبات التابات ومنع الرعشة الأفقية (Zero Font-Shift: وزن 600 ثابت).
* **الميزات والقدرات التشغيلية الميدانية والإدارية:**
  1. **إدارة الوقود وصيانة الأسطول:**
     - تسجيل تفويل الوقود (قراءة العداد، الكمية باللتر، سعر اللتر، إجمالي التكلفة، حساب المسافة منذ آخر تفويل، ومعدل الاستهلاك كم/لتر).
     - تسجيل غيارات الزيت والفلتر، مع كتابة حد التنبيه يدوياً بالكيلومتر المسبق (`alert_km_before`) وفق رغبة المستخدم واختياراته المخصصة.
     - تنبيه تلقائي لانتهاء رخصة المركبة قبل 30 يوماً من تاريخ الانتهاء.
     - تخصيص أكثر من سائق ووردية لنفس السيارة بمواعيد الورديات (صباحية، مسائية، ليلية).
  2. **خطوط السير والزيارات الميدانية:**
     - استعراض خط السير اليومي المنظم للمندوب حسب جدول المحلات.
     - تسجيل الزيارات الإيجابية (بفاتورة بيع) أو السلبية (مع تحديد السبب: محل مغلق، لا توجد نقدية، بضاعة كافية، صنف غير متوفر، تأجيل لموعد محدد مع إحداثيات الـ GPS).
     - تنبيه رقابي صارم للإدارة والمشرف فور تكرار الزيارة السلبية 3 مرات لنفس المحل.
  3. **التحويل بين سيارتين في الشارع (مناقلات الميدان اللحظية):**
     - شاشة فورية للمناقلة بين سيارتين بموافقة الطرفين (إرسال طلب ➔ قبول/رفض من المندوب الزميل).
     - شريط رقابي مباشر ودائم في لوحة المشرف لتوثيق جميع تحويلات الشارع وأصنافها وكمياتها وحالتها.
  4. **إثبات التسليم وتفقيط الطرود:**
     - التقاط صورة إثبات تسليم البضاعة بالكاميرا للمحل أثناء إصدار الفاتورة.
     - تفقيط عدد الكراتين والقطع والبنود المفرغة وطباعتها وتوثيقها في الإيصال.
  5. **طباعة إذن الصرف والتحميل:**
     - زر طباعة رسمي لإذن التحميل الصباحي بعد اعتماد المشرف، متضمناً جدول الأصناف المصرح بها وبيانات السيارة والمندوب والمستودع، مع التواقيع الثلاثية الرسمية (أمين المستودع، السائق، المشرف).
  6. **لوحة الإدارة والرقابة المركزية (KPIs):**
     - تبويب مستقل جديد: "خطوط السير والرقابة الميدانية (KPIs)" يوضح معدل إنجاز الزيارات، نسبة الضربات الناجحة (Strike Rate %)، تحليل أسباب الرفض، واستهلاك وقود الأسطول، مع جدول جدولة خطوط سير المحلات.
  7. **مركز قيادة المندوب الدائم وبدء الرحلة المباشر (Driver Cockpit & Standalone Mobile Workspace):**
     - ترقية شاشة المندوب الميدانية (`/van-sales`) لتصبح مركز قيادة تشغيلي دائم (Driver Cockpit) قبل وأثناء رحلة التوزيع.
     - بطاقة فحص المركبة الدائمة (لوحة السيارة، الموديل، قراءة العداد الحالية، نوع الوقود، تنبيهات الزيت والرخصة مع أزرار سريعة لتسجيل الوقود والزيوت).
     - إتاحة زر مباشر للانطلاق وبدء الرحلة فوراً (`startTripMutation`) بالبضاعة المتوفرة بالسيارة بالفعل، مع إبقاء زر إذن التحميل الصباحي.
     - إتاحة تصفح خط السير، فحص بضاعة السيارة الحالية، أذونات التحميل، وسجلات الوقود والأسطول دون اشتراط وجود رحلة نشطة مفتوحة.
     - إضافة زر انتقال مباشر في الهيدر إلى لوحة المشرف المركزية (`/inventory/van-sales`).
* **الملفات المتصلة:**
  - `backend/src/database/migrations/2040000000158_fleet_maintenance_visits_and_transfers.ts`
  - `backend/src/modules/delivery-reps/van-sales.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.controller.ts`
  - `frontend/src/features/delivery-reps/api/van-sales.api.ts`
  - `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesAdminManagementPage.tsx`
  - `frontend/src/features/delivery-reps/components/VanItineraryTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanFleetTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanTransferModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanRoutesKpiAdminTab.tsx`
  - `frontend/src/features/delivery-reps/components/VehicleMaintenanceModal.tsx`
  - `frontend/src/features/delivery-reps/components/AssignDriverModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanLoadRequisitionsAdminTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanSaleTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanSalesReceiptModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanInventoryTab.tsx`
  - `frontend/src/features/delivery-reps/components/FleetVehiclesTab.tsx`
  - `frontend/src/features/delivery-reps/components/DriverNewLoadRequisitionView.tsx`
* **التحقق:**
  - نجاح الفحص النوعي للفرونت إند والباك إند (`tsc` بنسبة 100% و `Exit code 0`).
  - اجتياز حراس الباك إند (`npm run guards:backend`) بنجاح تام 100%.

---


<!-- migrated:cap-206:end -->

<a id="cap-207"></a>
<!-- migrated:cap-207:start -->
### قدرة: منظومة أذونات تحميل سيارات الفان الموحدة والإسناد المباشر بدون بوب اب (Unified Van Load Requisitions & Direct Dispatch Engine)
* **الحالة:** مكتملة 100% معتمدة وفق دستوري Single Source of Truth و Zero-Popup Full Width Standard.
* **المسارات:** `/inventory/van-sales` (لوحة المشرف - تبويب أذونات التحميل)، `/van-sales` (بوابة المندوب الميدانية).
* **الملفات المنفذة والداعمة:**
  - **الواجهات الموحدة:** `frontend/src/features/delivery-reps/components/DriverNewLoadRequisitionView.tsx` (تم تصديره كـ `UnifiedLoadRequisitionView`)، `frontend/src/features/delivery-reps/components/VanLoadRequisitionsAdminTab.tsx`.
  - **طبقة الاتصال بالبيانات:** `frontend/src/features/delivery-reps/api/van-sales.api.ts`، `frontend/src/features/delivery-reps/hooks/useDriverLoadRequisition.ts`.
  - **محرك الباك إند والكنترولر:** `backend/src/modules/delivery-reps/van-sales.service.ts` (`createLoadRequisitionByAdmin`)، `backend/src/modules/delivery-reps/van-sales.controller.ts` (`@Get('warehouses')`, `@Post('requisitions')`).
* **المعايير التشغيلية والوظيفية المنفذة:**
  1. **المكون الموحد الشامل (Single Source of Truth - Rule 11):** توحيد شاشة طلب وإعداد إذن التحميل الصباحي بين المندوب والمشرف في مكون قياسي واحد `DriverNewLoadRequisitionView` (`UnifiedLoadRequisitionView`) يعمل بنمطين (`mode="driver" | "admin"`).
  2. **إلغاء النوافذ المنبثقة (Zero-Popup Standard):** استبدال البوب اب بالكامل في شاشة المشرف بعرض كارت وشاشة فسيحة كاملة العرض (1280px View Switch عبر `viewMode`) تتيح للمشرف رؤية جدول الأصناف والبحث الذكي بالاسم والباركود ورصيد المخازن اللحظي براحة بصرية تامة.
  3. **مسار الإسناد المباشر للسائقين:** تمكين المشرف من إعداد إذن التحميل بالنيابة عن المندوب واختيار السائق من قائمة المناديب مع جلب لوحة سيارته تلقائياً.
  3ب. **مخزن السيارة والجرد داخل أذونات التحميل (2026-12-27):** قسم داخلي «مخزن السيارة والجرد» يعرض بضاعة كل عربية (مندوب/لوحة/أصناف/كميات/قيمة)، الجرد الصباحي المعلّق يتحل من نفس محرك جرد المندوب (احتفاظ/إرجاع الكل/إرجاع جزء)، إرجاع جزء أو الكل مباشرة للمخزن بكلمة سر المشرف كمستند VLR واحد (مرفوض أثناء رحلة مفتوحة أو جرد معلّق)، وتحميل إضافي يفتح إذن التحميل على نفس المندوب. تبويبات إدارة الفان الستة عشر مجمعة في ست مجموعات منطقية بدون فقد أي وظيفة وروابط ?tab= القديمة شغالة.
  4. **خياران تشغيليان للمشرف:**
     - «حفظ كإذن معلق»: تسجيل الإذن كمسودة بانتظار المراجعة والاعتماد لاحقاً.
     - «صرف وتحميل السيارة فوراً وبدء الرحلة»: تنفيذ آلي متكامل يخصم البضاعة من مستودع الصرف ويحولها لعهدة سيارة المندوب ويفتح رحلة التوزيع فوراً في خطوة واحدة.
  5. **شاشة نجاح تشغيلية واضحة:** عرض رقم إذن التحميل ورقم الرحلة المنطلقة وإمكانية العودة السلسة للقائمة بدون أي تكرار أو تعليق في الواجهة.
  6. **معيار الأداء الفائق ومنع التجمد (Zero-Freeze & Instant 0ms Architecture):** القضاء التام على بطء وتجمد الشاشة عند اختيار المندوب أو الصنف عبر:
     - تحسين `SearchableCombobox`: منع تصفية وفلترة مصفوفة الأصناف بالكامل عند إغلاق القائمة (`!isOpen`) عبر إرجاع مصفوفة فارغة ثابتة فوراً، وإضافة خاصية الإيقاف المبكر (`Early Break at 8 matches`) عند البحث بدل فحص كافة الأصناف بالكامل.
     - عزل وتغليف أسطر جدول الأصناف بمكون مميز ومحفوظ الذاكرة `RequisitionLineRow` مع `React.memo` ودوال استدعاء ثابتة `useCallback` ومساعدات بحث مستقرة خارج جسم المكون، مما منع إعادة تصيير أسطر الجدول نهائياً عند تغيير المندوب أو المخزن في الهيدر، وجعل الانتقال واستجابة الحقول لحظية (0ms) لكل من شاشة المندوب وشاشة المشرف معاً في المكون المشترك.
  7. **التنقل فائق السرعة عبر لوحة المفاتيح والتركيز التلقائي على الكمية (Auto-Focus & Auto-Select Qty on Product Selection):**
     - بمجرد اختيار الصنف بالماوس أو بالأسهم وزر Enter، ينتقل التركيز فورياً وبشكل تلقائي إلى حقل الكمية (`qty`) ويحدد الرقم الافتراضي (`1`) بالكامل عبر `select()`.
     - يتيح ذلك للمندوب أو المشرف كتابة العدد المطلوب مباشرة (مثال: `9`) دون الحاجة للنقر بالماوس أو مسح الرقم القديم.
     - عند الضغط على `Enter` في حقل الكمية، يتم تلقائياً فتح سطر جديد ونقل مؤشر التركيز مباشرة إلى حقل بحث الصنف التالي، مما يتيح إدخال الأصناف تباعاً بالكامل عبر الكيبورد بسرعة وسلاسة.



---


<!-- migrated:cap-207:end -->

<a id="cap-208"></a>
<!-- migrated:cap-208:start -->
### قدرة: محرك الطباعة الحرارية 80 مم لفواتير الفان سيلز الميدانية والمشاركة اللحظية (POS 80mm Thermal Receipt & Instant WhatsApp Sharing)
* **الحالة:** 🟢 مكتملة 100% ومختبرة بوحدات فحص برمجية (`van-sales-receipt.spec.ts`).
* **المسارات:** `/van-sales` (بوابة مبيعات الفان الميدانية - نافذة إيصال الفاتورة).
* **الملفات المنفذة والداعمة:**
  - **محرك وأدوات الطباعة:** `frontend/src/features/delivery-reps/utils/van-sales-receipt.utils.ts` (`buildVanSaleThermalReceiptHtml`, `printVanSaleThermalReceipt`, `formatVanSaleShareMessage`).
  - **محرك الطباعة الحرارية الصغير:** `frontend/src/lib/small-receipt-printer.ts` (دعم خطوط Cairo، مقاس 80 مم القياسي بعرض 72-74 مم الفعلي، وحماية حظر النوافذ المنبثقة عبر الـ Hidden Iframe).
  - **نافذة تأكيد الإيصال:** `frontend/src/features/delivery-reps/components/VanSalesReceiptModal.tsx`.
  - **شاشة مبيعات الفان:** `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`.
  - **اختبارات الوحدة:** `frontend/src/features/delivery-reps/utils/van-sales-receipt.spec.ts`.
* **المعايير التشغيلية والوظيفية المنفذة:**
  1. **العزل الطباعي التام لطابعات الـ 80 مم (Thermal Isolation):** القضاء الجذري على مشكلة تكسر الحروف رأسياً وطباعة خلفية المودال؛ حيث يتم توليد مستند حراري نقي مخصص لطابعات الإيصالات (POS80) بعرض ورق 80 مم (منطقة طباعة فعلية 74 مم) مع خط `Cairo` وهوامش صفرية لعدم إهدار الورق الحراري.
  2. **تفصيل كامل لبيانات الفاتورة الميدانية:** يشمل الإيصال اسم المؤسسة، رقم الفاتورة الموحد (`VAN-YYMMDD-XXXX`)، التاريخ والوقت، بيانات العميل وكوده وهاتفه، اسم المندوب ورقم لوحة السيارة، تفقيط الطرود (كراتين / قطع / بنود)، جدول الأصناف المباعة (الاسم، الكمية، السعر، والإجمالي لكل سطر)، الإجمالي العام بالعملة الرسمية، وطريقة السداد (نقدي / آجل).
  3. **توليد باركود الفاتورة القياسي (Code 128 SVG):** طباعة باركود SVG نقي في أسفل الإيصال لرقم الفاتورة لتسهيل مسحه وقراءته فورياً عبر الماسحات الضوئية في المحلات ولدى الحسابات.
  4. **مشاركة الإيصال عبر الواتساب (WhatsApp Receipt Sharing):** زر مباشر لمشاركة تفاصيل الفاتورة وتفقيط الطرود وبنودها المالية عبر محادثة واتساب العميل بنقرة واحدة.
  5. **حماية النوافذ المنبثقة (Popup Blocker Resilience):** في حال قام متصفح الجوال بحظر النوافذ المنبثقة (`window.open`)، يقوم المحرك تلقائياً بالتحويل لطباعة الـ Iframe المخفي بدون أي توقف أو رسائل خطأ للمندوب.
  6. **توحيد محرك وتصميم الفاتورة مع الكاشير عبر جميع المسارات الستة (`INV-VAN-RECEIPT-UNIFIED-POS-MODEL` — تحديث 2026-12-24):**
     - **المصدر الواحد للنموذج والإعدادات:** جميع مسارات الطباعة والمشاركة (الكاشير HTML، المندوب HTML بما في ذلك `VanSaleNewInvoiceModal`، بلوتوث الويب Android Chrome / iPhone Bluefy، تطبيق الأندرويد النيتيف `window.VanPrinter`، مشاركة آيفون PNG، ومشاركة واتساب) تقرأ نموذج مستند موحد `PosReceiptDocumentModel` ناتج من `buildReceiptDocument` (`frontend/src/lib/pos-printing/template-document.ts`) مع تمرير بيانات الفان الإضافية (كشف حساب العميل، أرقام التحويل، المندوب، السيارة، والمستودع الاختياري) عبر خطافات منظمة (`extraMetaRows` و`extraSections`) دون وجود محرك ثانٍ للسطور (`buildVanReceiptSectionLines` أُزيل بالكامل).
     - **راسم Canvas الحراري الموحد (`frontend/src/lib/pos-printing/model-thermal-canvas.ts`) ومسقط السطور (`frontend/src/lib/pos-printing/model-lines.ts`):** يرسم نفس نموذج الكاشير بدقة 203 DPI (`576px` لـ 80 مم و`384px` لـ 58 مم) بثيمات `boxed` (إطارات صناديق فعلية `strokeRect` وهيدر جدول أسود معكوس بأعمدة محاذاة يمين/وسط/يسار وباركود Code 128 نقي من `buildCode128Bars`) و`classic` و`ultra-compact` بارتفاع مضغوط أسرع في الإرسال عبر البلوتوث. تطبيق الأندرويد النيتيف يرسل البايتات النقطية الموحدة عبر `window.VanPrinter.printEscPos` (بعد إصلاح عيب تقسيم Base64 عند `0x8000` عبر `uint8ArrayToBase64`) فيعمل التصميم الموحد فوراً على نسخ الـ APK المثبتة دون إعادة بناء، مع احتفاظ وضع `codepage` بنفس مسقط السطور الموحد وتطوير `VanPrinterBridge.java` لدعم `small`/`noWrap`/إطارات `+---+`.
     - **ضمان وصول الإعدادات وتوحيد قراءة المفاتيح (`vanPrintShowWarehouse` / `printShowLocation`):** مسار `GET /api/driver-portal/van-sales/active-trip` يرسل `Cache-Control: private, no-cache, no-store, must-revalidate` مع `cache: 'no-store'` في الواجهة، ويضم مفاتيح الطباعة العامة والعملة مع تطبيع قيم `"false"` النصية في كل من `active-trip-reads.helper.ts` و`settings-reads.ts` و`isPrintToggleOn` (`shared.ts`) و`SettingsMainForm.tsx`. نافذة `VanSalesReceiptModal.tsx` تبدأ تحديث `active-trip` فور الفتح (بلا انتظار عند النقر) وتنتظر تحديثها قبل بناء النموذج في جميع المسارات بما في ذلك تطبيق الأندرويد النيتيف، وإغلاق `vanPrintShowWarehouse` أو `printShowLocation` أو `printShowBranch` يخفي المستودع في جميع المسارات.
     - **الحدود:** طباعة HTML الميدانية مخفية على هواتف المناديب وتبقى للكمبيوتر فقط (`INV-VAN-RECEIPT-NO-THERMAL-ON-REP-PHONE`)؛ طباعة البلوتوث عبر iPhone Bluefy تبقى محكومة بزمن ACK الفيزيائي لبروتوكول BLE (مع تسريع ملموس بفضل تقليل الارتفاع النقطي للإيصال وإزالة انتظار الشبكة لحظة النقر).
     - **أدلة التحقق (2026-12-24، قاعدة `92df180b7`):** اختبارات الواجهة (9 ملفات، 146 اختباراً: `template.spec.ts`، `model-thermal-canvas.spec.ts`، `van-sales-receipt.spec.ts`، `native-printer.util.spec.ts`، `escpos-printer.spec.ts`، `ios-thermal-share.util.spec.ts`، `VanSalesReceiptModal.spec.tsx`، `van-receipt-settings-cache.spec.ts`، `PrintingSettingsTab.spec.tsx`) واختبارات الباك إند (`van-active-trip-rep-data-hygiene.spec.ts`، `settings-allowlist-secrets.spec.ts`، `architecture-guard.spec.ts`، `p5-write-block-ttl-offline-queue.spec.ts`).

---


<!-- migrated:cap-208:end -->

<a id="cap-209"></a>
<!-- migrated:cap-209:start -->
### قدرة: نظام تخصيص وتوزيع خطوط السير والمناديب للمشرف (Supervisor Route & Rep Assignment System)
* **الحالة:** 🟢 مكتملة 100% معتمدة ومفعلة بالسيرفر والواجهة الميدانية.
* **المسارات:** `/inventory/van-sales` (لوحة المشرف - تبويب «خطوط السير والرقابة» - قسم «تخصيص خطوط السير والمناديب»).
* **الملفات المنفذة والداعمة:**
  - **محرك الباك إند والكنترولر:** `backend/src/modules/delivery-reps/van-sales.service.ts` (`getSupervisorCustomerRoutes`, `bulkAssignCustomerRoutes`, `setCustomerRouteSchedule`), `backend/src/modules/delivery-reps/van-sales.controller.ts` (`@Get('supervisor/customer-routes')`, `@Post('supervisor/customer-routes/bulk-assign')`, `@Post('customers/:id/route-schedule')`).
  - **طبقة الاتصال بالبيانات:** `frontend/src/features/delivery-reps/api/van-sales.api.ts` (`getSupervisorCustomerRoutes`, `bulkAssignCustomerRoutes`, `setCustomerRouteSchedule`, `SupervisorCustomerRouteItem`).
  - **واجهة المشرف:** `frontend/src/features/delivery-reps/components/VanRoutesKpiAdminTab.tsx`.
* **المعايير التشغيلية والوظيفية المنفذة:**
  1. **قاعدة بيانات المتاجر المركزية (Direct Customer Base Integration):** جلب كامل قاعدة بيانات متاجر التوزيع والعملاء مباشرة من جدول `customers` مع عزل المستأجر الصارم (`tenant_id`) واستخراج بيانات خط السير والمندوب من حقل `metadata` (يشمل `assigned_rep_id`, `assigned_rep_name`, `route`, `route_sequence`, `visit_days`, والرصيد الحالي).
  2. **شريط فلاتر المشرف الذكي (Supervisor Multi-Filter Strip):**
     - فلترة بالمندوب المسؤول (`CustomSelect`): عرض كافة المناديب، أو المتاجر غير المخصصة لمندوب (`unassigned`)، أو مندوب محدد.
     - فلترة بخط السير (`CustomSelect`): تجميع خطوط السير المتاحة ديناميكياً والتصفية بخط سير محدد.
     - البحث الفوري اللحظي بالاسم، الكود، رقم الهاتف، أو اسم خط السير.
  3. **التخصيص الفردي لخط ومندوب المتجر (Single Assignment Modal):** نافذة معيارية `StandardDialog` تدعم اختيار المندوب من قائمة `CustomSelect`، تحديد اسم خط السير، رقم ترتيب المحل في مسار السيارة، واختيار أيام الزيارة الأسبوعية المحددة بأزرار تفاعلية أنيقة.
  4. **شريط التخصيص الجماعي الذكي (Bulk Assignment Action Bar & Modal):**
     - إمكانية تحديد كافة المتاجر بنقرة واحدة («تحديد الكل») أو اختيار مجموعة متاجر محددة عبر الـ Checkbox.
     - ظهور شريط الإجراء الجماعي تلقائياً يعرض عدد المتاجر المختارة وزر التخصيص الجماعي.
     - نافذة التخصيص الجماعي تتيح للمشرف نقل أو إسناد المتاجر المختارة لمندوب جديد دفعة واحدة أو تفريغ المندوب، وتوحيد اسم خط السير، وتوحيد أيام الزيارة الأسبوعية بنقرة زر.
  5. **الربط العضوي الفوري بتطبيق المندوب الميداني (Driver Cockpit Automatic Sync):** بمجرد تخصيص المتاجر أو تحديث خطوط سيرها، تنعكس التعديلات فورياً في خط سير المندوب (`driver-itinerary`) وتطبيق التوزيع الميداني لتبدأ زيارتها وفق الخطة اليومية.

---


<!-- migrated:cap-209:end -->

<a id="cap-223"></a>
<!-- migrated:cap-223:start -->
## 189. منظومة تعبئة أذونات التحميل الميداني ووحدات التوزيع المتعددة (Van Sales Load Requisition Multi-Unit Packaging Standard)
* **الحالة / الإنجاز:** 🟢 مكتمل 100% ومتحقق ببناء نظيف (Clean Build) للباك إند والفرونت إند (30 سبتمبر 2026).
* **المسار:** `/driver` (شاشة طلب إذن التحميل للمندوب)، `/delivery-reps` (تبويب أذونات التحميل للمشرف وإسناد الصرف المباشر).
* **المرجعية المعمارية والتشغيلية:**
  - معالجة طبيعة شركات التوزيع والمندوبين الميدانيين (FMCG / Van Sales) حيث يتم طلب وتحميل البضائع بالكرتونة والقطع المنفردة والأصناف الوزنية (كجم/جرام) بدلاً من الاقتصار على القطع المفردة.
  - الحفاظ الصارم على ثابت الرصيد المخزني الأساسي (Base Unit Invariant): يتعامل المخزن وخصم الكميات بالوحدة الأساسية (إجمالي القطع المخزنية أو الكيلوجرامات) مع تمثيل تشغيلي وبصري فائق السلاسة (Packaging Breakdown: `X كرتونة + Y قطعة = Z قطعة إجمالية`).
* **التفاصيل التقنية المنفذة:**
  1. **الباك إند (`van-sales.service.ts`):**
     - ربط `getDriverAvailableProducts` و `listLoadRequisitions` بجدول وحدات التعبئة `product_units` لجلب مضاعف الكرتونة (`packagingUnit: { name, multiplier }`) وتمييز الأصناف الوزنية (`isWeight: true` لـ كجم/جرام).
     - الحساب التلقائي لتفاصيل التعبئة للأذونات السابقة والجديدة وتوليد النص الوصفي المعتمد (`packingText` مثل `5 كرتونة + 4 قطعة`).
  2. **واجهات وشاشات إذن التحميل الميداني (`DriverNewLoadRequisitionView.tsx`):**
     - ضغط الصفحة بالكامل لتصبح انسيابية ومدمجة، ودمج بيانات المندوب والمركبة في سطر مدمج واحد.
     - الالتزام الصارم بدستور أزرار العدادات والكميات في الواجهات العربية (Strict RTL Stepper Standard): الزائد `+` دائماً على اليمين برمجياً وبصرياً، والناقص `-` دائماً على اليسار: `[ + ] (الكمية) [ - ]`.
     - دعم عدادين متجاورين في صف واحد للأصناف ذات الكراتين: عداد الكراتين `[+] (كرتونة) [-]` وبجواره عداد القطع الفرط `[+] (قطع) [-]` مع حساب إجمالي القطع المخزنية لحظياً.
     - دعم الأصناف الوزنية بالكسور العشرية (مثل `12.5 كجم`) والأصناف العادية بالقطعة.
     - كروت الموبايل المضغوطة: عرض الرصيد والمطلوب وعدادات الكراتين والقطع وزر الحذف في صفوف متوازنة بدون أي سكرول عرضي.
  3. **لوحة تحكم ومراجعة المشرف ونماذج الطباعة (`VanLoadRequisitionsAdminTab.tsx`):**
     - دعم تعديل الكراتين والقطع في نافذة مراجعة واعتماد المشرف بعدادات RTL متناسقة.
     - قوالب الطباعة الرسمية: تضمين بيان التعبئة الفعلي (`packingText`) في الإيصال الحراري للمستودع (80mm) وفي النموذج الحكومي والرسمي بحجم A4 في عمود مستقل مع توقيعات أمين المستودع والمندوب ومشرف الحركة.
  4. **نظام حفظ المسودة التلقائي (Draft Persistence):** حفظ بنود وأصناف إذن التحميل محلياً فور إدخالها ومنع فقدان البيانات عند الخروج العرضي أو إعادة تحميل الصفحة.
* **الملفات المتصلة:**
  - `backend/src/modules/delivery-reps/van-sales.service.ts`
  - `frontend/src/features/delivery-reps/api/van-sales.api.ts`
  - `frontend/src/features/delivery-reps/components/DriverNewLoadRequisitionView.tsx`
  - `frontend/src/features/delivery-reps/components/VanLoadRequisitionsAdminTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanCollectionTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanItineraryTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanSaleCheckoutModal.tsx`

---


<!-- migrated:cap-223:end -->

<a id="cap-278"></a>
<!-- migrated:cap-278:start -->
## 234. الترقية المؤسسية المتكاملة لقطاع الفان وتوزيع الجملة (Wholesale & Van Distribution Enterprise Enhancements)
* **الحالة / الإنجاز:** مكتمل ومتحقق بنسبة 100% (أكتوبر 2026).
* **المسار:** مساحة عمل الفان وتوزيع الجملة `/van-sales` وبوابة المندوب `/driver` وإعدادات القطاعات `vertical-scope.ts`.
* **الهدف:** إغلاق الحلقة التشغيلية والمحاسبية والرقابية الكاملة بين الحجز المسبق (Pre-Sales) وأذونات التحميل وفواتير الجملة، وبناء محرك عمولات وحوافز المندوبين وصرفها بقيد مزدوج، وتفعيل الرقابة الجغرافية (Geofencing) بالمتر بين إحداثيات المندوب وإحداثيات العميل، وتتبع الصلاحية والتشغيلات (FEFO) لبضاعة السيارات، وتنقية إعدادات قطاع الجملة والفان.
* **المحرك والميزات المنفذة:**
  1. **إغلاق الحلقة بين أوامر الحجز المسبق المعتمدة وأذونات التحميل وفواتير الجملة (`VAN-7`):**
     - **تجميع الأوامر في إذن تحميل فان صباحي (`POST /api/van-sales/admin/pre-sales-orders/consolidate-to-requisition`):** اختيار عدة أوامر Pre-Sales معتمدة (`approved`) وتجميع أصنافها وكمياتها آلياً في إذن تحميل (`VL-YYMMDD-XXXX`) لمندوب التوزيع والمستودع المختار، مع فك الحجز المخزني المبدئي (`releaseLocationStock`) بالترتيب القانوني التصاعدي لـ `productId` لتفادي الازدواج عند صرف البضاعة لعهدة الفان، وتحويل حالة الأوامر المصدرية إلى `converted` (تم التحويل).
     - **التحويل المباشر بنقرة واحدة إلى فاتورة بيع جملة مرحلة (`POST /api/van-sales/admin/pre-sales-orders/:id/convert-to-invoice`):** تحويل أمر الحجز المعتمد مباشرة إلى فاتورة مبيعات جملة رسمية في `SalesWriteService.createSale` مع تمرير `SystemApprovedSaleTerms` للحفاظ على أسعار وخصومات المشرف المعتمدة، وإعادة الحجز تلقائياً (Compensating Re-reservation) في حال فشل الترحيل.
  2. **محرك عمولات وحوافز مناديب المبيعات والتحصيل وصرفها محاسبياً (`VAN-8`):**
     - محرك حسابي نقي `calculateRepCommissionMetrics` في `rep-target.engine.ts` يحسب عمولة المبيعات (`% من المبيعات الفعلية`)، وعمولة التحصيل النقدي (`% من التحصيل الفعلي`)، ومكافأة تحقيق التارجت الإضافية (`% إضافية عند تحقيق تارجت المبيعات بنسبة >= 100%`)، مع خصم المبالغ المنصرفة سابقاً وإظهار الرصيد المتبقي للصرف (`remainingPayableCommission`).
     - إمكانية ضبط نسب العمولات (افتراضياً على مستوى المنشأة أو مخصصة لكل مندوب في نافذة ضبط التارجت)، وزر **"صرف العمولة"** في تبويب `VanRepTargetsAdminTab.tsx` الذي يستدعي `POST /api/van-sales/admin/targets/settle-commission` لتوليد سند مصروف رسمي وحركة خزينة وقيد يومية محاسبي مزدوج متوازن (`AccountingPostingService.postExpense`).
  3. **التحقق الجغرافي الدقيق بالمتر ومطابقة النطاق الجغرافي للعميل (`Geofencing Verification - VAN-9`):**
     - محرك استخراج الإحداثيات الذكي `extractCoordinatesFromCustomerLocation` من حقول `gps_lat`/`gps_lng` أو من روابط خرائط جوجل (`@lat,lng` و `?q=lat,lng`) مع حفظ الإحداثيات تلقائياً في بطاقة العميل عند تحديث جدول خطوط السير.
     - حساب المسافة الدقيقة بالمتر عبر معادلة Haversine (`calculateHaversineDistanceMeters` و `evaluateGeofenceCompliance` بنطاق قياسي 300 متر) وعرض شارة المطابقة الجغرافية (`داخل النطاق (X م)` باللون الزمردي أو `خارج النطاق (X كم)` باللون الأحمر التحذيري) في جدول الزيارات الميدانية وبطاقة KPI الالتزام الجغرافي (`VanRoutesKpiAdminTab.tsx`) وفي نافذة تفاصيل رحلة الفان للفواتير والتحصيلات (`VanTripsTab.tsx`).
  4. **الوعي بتواريخ الصلاحية والتشغيلات لبضاعة الفان والمستودع (`FEFO Batch & Expiry Awareness - VAN-10`):**
     - دالة نقية `evaluateBatchExpiryStatus` تقيم أقرب تشغيلة فعالة (`pharmacy_batches` مرتبة تصاعدياً حسب `expiry_date` أو بيانات الصلاحية في `products.metadata`) وتصنفها إلى (`expired`, `near_expiry` خلال 60 يوماً، `valid`, `no_expiry`).
     - إظهار شارات التنبيه البصرية (`منتهي الصلاحية`، `FEFO قريب الانتهاء (X يوم)`، `صلاحية: YYYY-MM-DD`) للمندوب والمشرف في شاشة بيع الفان الميدانية (`VanSaleTab.tsx`) وفي شاشة طلب وأذونات التحميل الموحدة (`DriverNewLoadRequisitionView.tsx`) لتطبيق مبدأ الصرف للأقرب انتهاءً أولاً (FEFO).
  5. **تنقية إعدادات نمط الفان وتوزيع الجملة (`VAN-11`):**
     - تحديث `vertical-scope.ts` لإخفاء تبويبات التجارة الإلكترونية الاستهلاكية (`storefront` و `marketplaces`) افتراضياً في نمط `wholesale_van` ما لم يتم تفعيل المتجر الإلكتروني صراحةً (`settings?.storefrontModuleEnabled === true`).
* **الملفات المنفذة:**
  - `backend/src/modules/delivery-reps/rep-target.engine.ts`
  - `backend/test/critical/rep-target-engine.spec.ts`
  - `backend/src/modules/delivery-reps/services/van-pre-sales.service.ts`
  - `backend/src/modules/delivery-reps/services/van-targets.service.ts`
  - `backend/src/modules/delivery-reps/services/van-routes.service.ts`
  - `backend/src/modules/delivery-reps/services/van-requisitions.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.controller.ts`
  - `frontend/src/features/delivery-reps/api/van-sales.api.ts`
  - `frontend/src/features/delivery-reps/components/VanPreSalesAdminTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanRepTargetsAdminTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanRoutesKpiAdminTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanTripsTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanSaleTab.tsx`
  - `frontend/src/features/delivery-reps/components/DriverNewLoadRequisitionView.tsx`
  - `frontend/src/shared/verticals/vertical-scope.ts`

---


<!-- migrated:cap-278:end -->

<a id="cap-279"></a>
<!-- migrated:cap-279:start -->
## 235. رادار مكافحة الشبهات والتلاعب لمناديب التوزيع وعزل مديونيات العملاء المشتركين (Van Sales Fraud Radar & Multi-Rep Isolated Balances)
* **الحالة / الإنجاز:** 🟢 مكتمل ومتحقق ومختبر E2E بنسبة 100% (أكتوبر 2026).
* **المسار:** شاشة إدارة الفان والجملة `/van-sales/management` (تبويب "رادار الشبهات") وجرس إشعارات المالك العلوي وتطبيق بوابة المندوب الميداني.
* **الهدف:** توفير حصانة تامة ضد كافة أشكال السرقة والتلاعب وسد جميع الثغرات الميدانية التي قد يستغلها مندوب التوزيع، والتفوق التقني والرقابي الصارم على برامج التوزيع المتخصصة (مثل QuickSales و SalesNuzz)، مع تمكين خدمة العميل الواحد بواسطة أكثر من مندوب وعزل مديونية كل مندوب منعاً للخلط والسرقة.
* **المحرك والميزات المنفذة:**
  1. **رادار الشبهات وصمامات الأمان الـ 12 النشطة لمنع السرقة والتلاعب (كانت 13 — أُلغي صمام 7 بأمر المستخدم 2026-12-03، INV-VAN-REP-SELF-SETTLE-NO-PIN):**
     - **صمام 1 - كسر السعر المعتمد (Price Manipulation):** حظر تعديل أو بيع أي صنف بأقل من السعر المعتمد بالنظام إلا برمز PIN معتمد للمشرف (`PRICE_DISCOUNT_REQUIRES_SUPERVISOR_PIN`).
     - **صمام 2 - البونص والعينات المجانية (Unauthorized Bonus):** حظر إعطاء أي صنف مجاني أو بسعر صفر إلا في وجود عرض ترويجي نشط أو اعتماد مشرف (`BONUS_REQUIRES_SUPERVISOR_PIN`).
     - **صمام 3 - فصل المهام والاعتماد الذاتي (Maker-Checker Self-Approval):** منع المندوب من إدخال رمزه الشخصي لاعتماد تجاوزاته التشغيلية بنفسه (`MAKER_CHECKER_SELF_APPROVAL`).
     - **صمام 4 - تخمين الرمز السري (Invalid PIN):** حظر أي محاولات إدخال رموز عشوائية أو غير صحيحة للمشرف وتوثيق محاولة التخمين فورياً (`INVALID_SUPERVISOR_PIN`).
     - **صمام 5 - الدفع الإلكتروني الوهمي (Fake Card Payment):** إلزام تسجيل رقم الإيصال البنكي / التفويض لمدفوعات الشبكة والبطاقات لمنع تسجيل مبيعات نقدية كمدفوعات إلكترونية وهمية بدون إيصال (`CARD_PAYMENT_REQUIRES_SUPERVISOR_PIN`).
     - **صمام 6 - البيع الآجل لعملاء الكاش (Cash-Only Credit):** حظر البيع الآجل لأي عميل مصنف نقدي (`credit_limit = 0`) بدون موافقة المشرف برمز PIN (`CASH_ONLY_CUSTOMER`).
     - **صمام 7 - الديون الوهمية لعملاء جدد (New Customer Credit Bypass):** **ملغى بأمر المستخدم (2026-12-03، INV-VAN-REP-SELF-SETTLE-NO-PIN):** البيع الآجل لعميل ميداني جديد غير مسجل مسبقاً لم يعد يتطلب رمز المشرف — المندوب يبيع آجلاً للعميل الجديد وحده، والرقابة مراجعة الإدارة بعد الإغلاق. كان سابقاً: حظر فتح حساب آجل لعميل جديد لمنع المديونيات الوهمية (`NEW_CUSTOMER_CREDIT_REQUIRES_SUPERVISOR_PIN`).
     - **صمام 8 - المرتجع العيني لأصناف لم تُبَع (Unlinked Return Fraud):** فحص السجل البيعي التاريخي ورفض مرتجع أي صنف لم يشتره العميل من المندوب (`RETURN_QTY_EXCEEDS_SOLD`).
     - **صمام 9 - تضخيم سعر المرتجع (Inflated Return Price):** إلزام المرتجع بسعر لا يتجاوز صافي سعر البيع التاريخي للعميل (`RETURN_PRICE_EXCEEDS_NET`).
     - **صمام 10 - سقف رد النقدية الفوري (Cash Refund Cap):** حظر رد نقدية في المرتجع يتجاوز إجمالي النقدية المحصلة فعلياً في السيارة في تلك الرحلة (`INSUFFICIENT_REP_CASH_FOR_REFUND`).
     - **صمام 11 - حوكمة مصاريف الطريق (Road Expenses Abuse):** حظر المصاريف الفردية أو التراكمية التي تتجاوز سقف الحوكمة (مثل 150 ج.م للبنزين) بدون اعتماد المشرف (`EXPENSE_REQUIRES_SUPERVISOR_PIN`).
     - **صمام 12 - تدوير العداد للخلف (Odometer Rollback):** رفض أي قراءة لعداد الكيلومترات النهائي تقل عن قراءة بداية الرحلة (`INVALID_ODOMETER`).
     - **صمام 13 - الزيارات الوهمية الجغرافية (Ghost Visits / Geofence Violation):** فحص إحداثيات GPS وحساب البعد عن العميل، ورصد أي زيارة تتجاوز الحد المسموح (300 متر) كشبهة تلاعب جغرافية.
  2. **العزل التام لمديونيات المناديب على العميل المشترك (Multi-Rep Isolated Customer Debt Balances):**
     - عند اشتراك أكثر من مندوب في خدمة نفس العميل، يحسب النظام تلقائياً رصيد مديونية مستقل لكل مندوب على حدة (`isolated.repBalance`)، مع عرض شفاف لمديونية زملائه وإجمالي رصيد الشركة.
     - **حظر التحصيل المتقاطع:** يُمنع منعاً باتاً لأي مندوب تحصيل مليم واحد من مديونية تخص مندوباً آخر (`REP_ISOLATED_BALANCE_EXCEEDED`).
     - **رؤية المشرف الموحدة:** يرى المشرف في الداشبورد تفصيلاً دقيقاً لكل مندوب ورصيده لدى العميل مع إجمالي الشركة.
  3. **تسوية الرحلة الذاتية للمندوب (Rep Self-Settlement — INV-VAN-REP-SELF-SETTLE-NO-PIN، أمر المستخدم 2026-12-03):**
     - المندوب يقدّم تصفية يوميته بنفسه (`submitTripSettlement` / `settleTrip` على مسار المندوب) دون رمز مشرف؛ الباك إند لا يقرأ أي PIN ولا يبني سياق اعتماد مشرف على هذا المسار، وتُسجَّل التصفية بدون مشرف معتمد (`supervisor_id NULL`، طريقة الاعتماد `unrecorded`).
     - الرقابة تبقى في مراجعة الإدارة بعد الإغلاق: العجز (كاش أو بضاعة) يبقى معلقاً حتى يقرر المشرف تحميله على المندوب أو إعفاءه من شاشة الإدارة (`settleRepFinancialItem`)؛ وإبقاء بضاعة في السيارة لليوم التالي يكون بإقرار المندوب نفسه ويُراجَع بعد الإغلاق.
  4. **لوحة متابعة رادار الشبهات وإشعارات المالك الفورية:**
     - تبويب مخصص `رادار الشبهات` في شاشة إدارة الفان والجملة (`VanFraudRadarAdminTab.tsx`) يعرض مؤشرات الخطر وسجل العمليات وتصنيف المناديب عالي الخطورة.
     - إرسال إشعار فوري لجرس المالك/المشرف في شريط النظام العلوي (`ManagerNotificationsBell`) يوجه بنقرة واحدة إلى `/van-sales/management?tab=radar`.
     - إرسال تنبيه WhatsApp فوري للمالك عبر `WhatsAppGatewayService` في الشبهات الحرجة.
  5. **الاختبار والتحقق الشامل المؤتمت E2E:**
     - اختبار ومحاكاة كافة سيناريوهات المندوب الحرامي والتخريب والتحصيل المشترك بنسبة نجاح 100% عبر:
       `backend/test/e2e/van-sales-rogue-rep-and-multi-rep.e2e.ts`.
* **الملفات المنفذة:**
  - `backend/src/core/audit/audit.service.ts`
  - `backend/src/modules/delivery-reps/services/van-fraud-radar.service.ts`
  - `backend/src/modules/delivery-reps/services/van-returns.service.ts`
  - `backend/src/modules/delivery-reps/services/van-transfers.service.ts`
  - `backend/src/modules/delivery-reps/services/van-routes.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.controller.ts`
  - `backend/src/modules/accounting/accounting-posting.service.ts`
  - `backend/src/modules/manager-actions/manager-actions.service.ts`
  - `backend/src/modules/manager-actions/helpers/manager-actions.helper.ts`
  - `frontend/src/features/dashboard/components/ManagerNotificationsBell.tsx`
  - `frontend/src/features/delivery-reps/api/van-sales.api.ts`
  - `frontend/src/features/delivery-reps/components/VanFraudRadarAdminTab.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesAdminManagementPage.tsx`
  - `backend/test/e2e/van-sales-rogue-rep-and-multi-rep.e2e.ts`

---


<!-- migrated:cap-279:end -->

<a id="cap-280"></a>
<!-- migrated:cap-280:start -->
## 236. محرك العروض الترويجية الشرائحية المركبة والتحسين الرياضي لمسارات السير (FMCG Tiered Promotions & TSP Route Optimization)
* **الحالة / الإنجاز:** 🟢 مكتمل ومتحقق ومختبر حسابياً وتشغيلياً بنسبة 100% (أكتوبر 2026).
* **المسار:** شاشة إدارة الفان والجملة `/van-sales/management` (تبويب "العروض والخلطات" + زر "أقصر مسار خط سير" في تبويب مسارات التوزيع) وبوابة المندوب الميداني `/driver` (سلة البيع مع تطبيق العروض الفوري وتنبيهات البيع الإضافي Upsell + تبويب خط سير اليوم مع تحسين الترتيب الرياضي بالـ GPS).
* **الهدف:** تزويد منظومة الفان وتوزيع الجملة بأقوى أدوات الشركات العالمية للأغذية والاستهلاك السريع (FMCG):
  1. محرك عروض شرائحية وترويجية مرنة (Mix & Match و Buy X Get Y وشرائح الكمية والحد الأدنى للفاتورة) لزيادة متوسط حجم الفاتورة وسرعة دوران المخزون، مع محفزات ذكية تنبه المندوب لحظياً لتحفيز العميل على الشراء الإضافي.
  2. محرك رياضي لحل معضلة البائع المتجول (TSP) لخطوط سير المناديب لترتيب محطات الزيارات بأقصر مسافة وأقل زمن استهلاكاً للوقود.
* **المحرك والميزات المنفذة:**
  1. **محرك العروض والخصومات الشرائحية المركبة (FMCG Promotions Engine):**
     - **المحرك النقي:** `backend/src/modules/delivery-reps/fmcg-promotions.engine.ts` يقيم سلة المبيعات بسرعة فائقة (0ms) وبدون DB I/O مباشر، مما يتيح استدعاءه الفوري عند كل تغيير كمية في سلة المندوب.
     - **أنماط العروض المدعومة:**
       - **شرائح الكمية المتصاعدة (`tiered_qty`):** تحديد شرائح متعددة للصنف الواحد (مثال: من 10 إلى 24 كرتونة بخصم 5%، من 25 إلى 49 كرتونة بخصم 10% وبونص 2 كرتونة، 50 كرتونة فما فوق بخصم 15% وبونص 5 كرتونة مجانية).
       - **الخلطات المركبة (`mix_and_match`):** اشتراط شراء باقة أصناف محددة بكميات دنيا (مثال: 3 صنف A + 2 صنف B) للحصول على مكافأة (خصم مالي أو بونص عيني مجاني).
       - **شريحة القيمة الإجمالية للفاتورة (`invoice_threshold`):** مكافأة المشتريات ذات القيمة المرتفعة بخصم فوري أو هدايا عينية فور تجاوز صافي الفاتورة حداً محدداً.
     - **فصل أصناف البونص العيني:** تمييز بنود الهدايا بـ `isBonus: true` واستبعادها التلقائي من شروط التأهيل لتفادي الحلقات اللانهائية.
     - **محفزات البيع الإضافي الذكية (Upsell Nudges):** عند وصول سلة العميل إلى ما بين 40% و 70% من شريحة العرض التالية، يولد المحرك نصيحة استباقية بالكمية الناقصة وقيمة الوفر أو الهدية المتوقعة، مع زر نقرة واحدة للمندوب لإضافة الصنف فورياً للسلة.
     - **حوكمة العروض والميزانيات:** تقييد العروض بنوع العميل (`retail`, `wholesale`, `half_wholesale`, `key_account`) وقناة البيع وفترة السريان، وسقف مرات الاستخدام الأقصى (`max_usage_limit`).
     - **لوحة إدارة العروض للمشرف:** تبويب متكامل `العروض والخلطات` في `/van-sales/management` (`VanPromotionsAdminTab.tsx`) يشمل بطاقات KPI، وجدول العروض، ونافذة بناء شروط العرض ومكافآته وشرائحه، والتعطيل والتفعيل الفوري.
  2. **محرك التحسين الرياضي لمسارات السير (TSP Dynamic Route Optimization):**
     - **المحرك الرياضي النقي:** `backend/src/modules/delivery-reps/route-optimization.engine.ts` يحل معضلة البائع المتجول (TSP) لخط سير المندوب.
     - **خوارزمية الجار الأقرب + 2-Opt:** توليد مسار مبدئي باستخدام Greedy Nearest Neighbor بدءاً من موقع المندوب الحالي بالـ GPS أو المستودع، متبوعاً بخوارزمية التحسين المحلي للتقاطعات (2-Opt Local Search Heuristic) بحد أقصى 50 تكرار لفك تشابك الخطوط وتقليل المسافات البينية بالاعتماد على مسافة هافرسين الجيوديسية (Haversine Formula).
     - **الحفاظ التام على العملاء غير المحددين جغرافياً:** العملاء الذين لا تتوفر لهم إحداثيات GPS يُحفظون في ذيل المسار بعلامة واضحة `isUnmappedGps: true` لمنع سقوطهم من الزيارة الميدانية.
     - **حساب التوفير التشغيلي والزمن:** حساب مسافة المسار الحالي والمحسن بدقة، وإظهار وفر الكيلومترات ونسبة التوفير المئوية (`distanceSavedKm`, `savingsPercentage`) والزمن التقديري للتنقل.
     - **التحسين الميداني بنقرة واحدة:** زر "أقصر مسار (TSP)" في تبويب خط سير المندوب (`VanItineraryTab.tsx`) يستدعي الموقع الجغرافي للمندوب عبر المتصفح/الهاتف، ويعرض نافذة مقارنة المسارين وخريطة المحطات، مع إمكانية اعتماد الترتيب الجديد وحفظه فورياً في قاعدة البيانات بجدول `van_customer_routes.stop_sequence`.
     - **دعم المشرف:** إمكانية تحسين مسار أي خط سير في تبويب مسارات التوزيع من لوحة الإدارة (`VanRoutesKpiAdminTab.tsx`).
  3. **قاعدة البيانات والهجرة:**
     - جدول `fmcg_promotions` وهجرة `2040000000221_fmcg_promotions_and_route_optimization.ts` مع فهارس الأداء على `(tenant_id, is_active, start_date, end_date)`.
  4. **الاختبار والتحقق الحسابي الشامل:**
     - تغطية المحركين الرياضيين بنسبة 100% عبر:
       `backend/test/critical/van-fmcg-promotions-and-route-opt.spec.ts`.
* **الملفات المنفذة:**
  - `backend/src/database/migrations/2040000000221_fmcg_promotions_and_route_optimization.ts`
  - `backend/src/database/database.types.ts`
  - `backend/src/modules/delivery-reps/fmcg-promotions.engine.ts`
  - `backend/src/modules/delivery-reps/route-optimization.engine.ts`
  - `backend/src/modules/delivery-reps/services/van-promotions.service.ts`
  - `backend/src/modules/delivery-reps/services/van-routes.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.controller.ts`
  - `backend/src/modules/delivery-reps/delivery-reps.module.ts`
  - `frontend/src/features/delivery-reps/api/van-sales.api.ts`
  - `frontend/src/features/delivery-reps/components/VanPromotionsAdminTab.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesAdminManagementPage.tsx`
  - `frontend/src/features/delivery-reps/components/VanItineraryTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanRoutesKpiAdminTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanSaleTab.tsx`
  - `backend/test/critical/van-fmcg-promotions-and-route-opt.spec.ts`

---


<!-- migrated:cap-280:end -->

<a id="cap-281"></a>
<!-- migrated:cap-281:start -->
## 237. جناح التنفيذ الميداني لمبيعات الفان والتسويق التجاري والطباعة الحرارية وتتبع الزيارات ومعدل الضرب (FMCG Van Sales Execution, Trade Marketing, Direct Bluetooth ESC/POS & Live Fleet Supervisor)
* **الحالة / الإنجاز:** 🟢 مكتمل ومتحقق ومختبر حسابياً وتشغيلياً بنسبة 100% (أكتوبر 2026).
* **المسار:** شاشة إدارة الفان والجملة `/van-sales/management` (تبويب "التتبع والميدان" الجديد مع مؤشرات Strike-Rate وخريطة مسار الخبز Breadcrumbs وسجل الزيارات والتفتيش) وبوابة المندوب الميداني `/driver` (تبويب خط السير مع أزرار بدء الزيارة بالـ GPS، جرد الرفوف الاختياري، تفتيش الأصول والمنافسين، وإصدار الفواتير مع زر طباعة حرارية لاسلكية بلوتوث ESC/POS مباشرة 58mm/80mm).
* **الهدف:** استكمال تفوق المنظومة على منصات FMCG الرائدة (SalesBuzz و QuickSales) بسد كافة الفجوات الميدانية عبر خمس ركائز تشغيلية محكمة:
  1. حوكمة الزيارة الميدانية خطوة بخطوة (Structured Store Visit Workflow): تسجيل الحضور الجغرافي بالـ GPS مع التحقق من سياج 300 متر (Geofencing)، وإتاحة جرد الرفوف كخطوة اختيارية غير إجبارية منعاً لتعطيل المندوب، وإلزامية تسجيل أسباب عدم البيع المعيارية، وحساب زمن المكوث الدقيق ومعدل الضرب (Strike-Rate).
  2. التسويق التجاري ورقابة الأصول وثلاجات الشركة وأسعار المنافسين (Trade Marketing, Cooler Inspection & Competitor Price Survey).
  3. الطباعة الحرارية المحمولة المباشرة عبر البلوتوث (Direct Bluetooth ESC/POS Printing): طباعة الإيصالات والفواتير الميدانية من متصفح الهاتف مباشرة على طابعات الحزام (58mm/80mm) وطابعات Sunmi/iMin بدون برامج وسيطة.
  4. محرك المزامنة غير المتصلة (Offline-First Driver Van Sales Sync): طابور محلي في المتصفح (IndexedDB) يتيح البيع والجرد وتسجيل الزيارات بدون إنترنت مع مزامنة ذرية عند عودة الاتصال.
  5. تتبع الأسطول الميداني اللحظي ومعدل الضرب للمشرفين (Supervisor Live Breadcrumbs & Strike-Rate Analytics): لوحة تحكم تفاعلية للمشرفين توفر مؤشرات معدل النجاح/الضرب، وسجل زيارات المتاجر، والتفتيش التسويقي، ومسار تحركات المندوب اللحظي.
* **المحرك والميزات المنفذة:**
  1. **محرك حوكمة الزيارة ومعدل الضرب الجيوديسي النقي (FMCG Visit Execution Engine):**
     - **المحرك النقي:** `backend/src/modules/delivery-reps/fmcg-visit-execution.engine.ts` يحسب المسافات بصيغة هافرسين الجيوديسية، ويفحص سياج الـ 300 متر، ويحسب زمن المكوث بالدقائق، ويحلل أسباب عدم البيع ومعدل الضرب (Strike Rate) بشكل نقي 100% بدون أي اعتماديات خارجية.
     - **السياج الجغرافي ورادار الشبهات:** عند بعد المندوب أكثر من 300 متر عن العميل، يتم توثيق اختراق السياج (`is_geofence_breached: true`) وإرسال بلاغ فوري لرادار الشبهات (`VAN_SUSPICION_GEOFENCE_VIOLATION`) دون قطع عمل المندوب الميداني.
     - **تعلّم موقع محل العميل من GPS (2026-12-23):** العميل اللي مالوش عنوان أو موقع معروف بيتسجل له نقطة مرشحة من كل زيارة وفاتورة بيع ميداني (`van_customer_location_observations`، migration 0382)، والموقع بيتأكد ويتقفل بعد 3 نقط على الأقل في يومين مختلفين على الأقل جوه 100 متر من الوسيط (اتشدّت من 200 متر 2026-12-24 ضد قعدة القهوة الواحدة اللي تأكد كذا محل وهمي حواليها؛ حد التحذير البعيد بعد القفل لسه 200 متر) (`customers.gps_lat/gps_lng` بمصدر `gps_learned`)؛ بعد القفل البيع البعيد أكتر من 200 متر بيتحذر ويتسجل في رادار الشبهات والبيع بيتم من غير منع ولا رمز مشرف، والمدير يقدر يشوف الموقع والنقط ويصفّر الموقع المتعلَّم من `GET/POST /api/van-sales/admin/customers/:id/location[/reset]`، وإشارات العميل الوهمي (تليفون مكرر، أول بيع آجل من غير GPS، 3 فواتير من غير موقع ثابت) بتطلع للمدير كتنبيه بس. ولما موقع عميل يتأكد ويبقى فيه 3 عملاء مختلفين أو أكتر في نفس الحساب مواقعهم المتأكدة جوه 50 متر من نفس النقطة، بيطلع تنبيه رادار `VAN_SUSPICION_LOCATION_CLUSTER` بأسماء العملاء المتجمعين (مرة واحدة عند التأكيد، تحذير بس من غير منع ولا رمز مشرف) وبيظهر في رادار الشبهات وإجراءات المدير. مثبت بـ `backend/test/critical/van-customer-gps-location-learning.spec.ts`.
     - **رصيد الإيصال الأوفلاين ورقم المندوب كعميل (2026-12-24):** إيصال البيع الأوفلاين/غير المُزامَن بيطبع سطر «الرصيد خاضع لمراجعة الإدارة» مع كشف حساب العميل على كل مسارات الطباعة (HTML الحراري، native/iOS، ESC/POS بلوتوث، واتساب) لأن الرصيد محسوب من نسخة الجهاز قبل ما الإدارة تشوفه، والإيصال الأونلاين ما بيطبعش السطر؛ ومفيش وقت آخر مزامنة محمول في بيانات الإيصال فالسطر لوحده. والمندوب ما يقدرش يسجل رقم تليفونه هو كرقم عميل في أي مسار إنشاء عميل فان (إنشاء السائق الميداني، عميل جديد في بيع ميداني، إنشاء تلقائي في Pre-Sales) — الرفض برسالة عربية واضحة وبمقارنة الرقم موحّدة (+20/0020/01 نفس الرقم). مثبت بـ `van-sales-receipt.spec.ts` و`escpos-printer.spec.ts` و`backend/test/critical/van-pack4-permissions.spec.ts`.
     - **خطوات GPS حسب الجهاز وتنبيهات ما بتتكررش (2026-12-23):** نافذة تفعيل GPS الإلزامي بتعرض خطوات الإصلاح حسب الجهاز الحقيقي — آيفون (بما فيه اختصار الشاشة الرئيسية اللي إذن الموقع بتاعه ما بيورثش Safari) بياخد خطوات Safari وخدمات الموقع ومسح الاختصار وإعادة إضافته، وأندرويد بيحتفظ بخطوات شريط الإشعارات؛ والتنبيهات المتطابقة (نفس النوع والرسالة) ما بتتكدسش فوق بعض، اللي على الشاشة بيتجدد مكانه. مثبت بـ `VanGpsMandatoryModal.spec.tsx` و`system-alert.spec.tsx`.
     - **جرد الرفوف الاختياري السريع:** زر "جرد الرف (اختياري)" في شريط الإجراءات السريعة يفتح نافذة تفاعلية (`VanStoreInventoryModal.tsx`) تلتزم بدستور RTL (+ يميناً و - يساراً) وبحث فوري في الكتالوج، مع إمكانية التخطي المباشر إلى البيع.
     - **حوكمة إنهاء الزيارة وأسباب عدم البيع:** لا يُسمح بإغلاق الزيارة بدون بيع إلا باختيار سبب رسمي موثق (`stock_sufficient`, `shop_closed`, `decision_maker_absent`, `no_cash`, `credit_limit_exceeded`, `competitor_promotions`, `price_objection`, `damaged_goods_issue`, `other`).
  2. **مسح التسويق التجاري وثلاجات الشركة وأسعار المنافسين:**
     - نافذة فحص ميدانية متكاملة (`VanTradeSurveyModal.tsx`) تشمل فحص سلامة أصول وثلاجات الشركة ونظافتها ودرجة برودتها، والتأكد من خلوها من منتجات المنافسين (`is_pure_company_cooler`)، بالإضافة لجدول ديناميكي لرصد أسعار المنافسين في السوق والتقاط الصور الفوتوغرافية التوثيقية.
  3. **محرك الطباعة الحرارية البلوتوث المباشرة ESC/POS:**
     - أداة `escpos-printer.util.ts` لتوليد أوامر ESC/POS الخام المتوافقة مع طابعات الحزام 58 مم و 80 مم وأجهزة كاشير أندرويد الذكية.
     - اتصال مباشر بالبلوتوث عبر Web Bluetooth API (`navigator.bluetooth`) مع تقسيم البيانات إلى حزم 512 بايت (Chunking & Flow Control) لمنع اختناق الطابعات المحمولة.
     - زر مخصص "بلوتوث ESC/POS (58mm)" في نافذة إيصال البيع (`VanSalesReceiptModal.tsx`) يطبع الإيصال فورياً بضغطة زر واحدة شاملاً باركود الفاتورة وتفقيط الطرود وطرق الدفع.
  4. **محرك المزامنة غير المتصلة (Offline-First Sync):**
     - محرك `van-sales-offline.db.ts` و`van-sync.engine.ts` المعتمد على IndexedDB لتخزين طابور المبيعات والتحصيلات والمرتجعات وأذونات التحميل محلياً بعزل صارم لكل مستأجر وحجر للعمليات المرفوضة (`400/403/409/422` أو تجاوز حد المحاولات) ومزامنتها مع خادم الأوراكل السحابي فور استقرار الاتصال.
  5. **لوحة تتبع المشرف والميدان (Supervisor Visits & Strike-Rate Admin Tab):**
     - تبويب "التتبع والميدان" (`VanVisitsTrackingAdminTab.tsx`) في لوحة إدارة الفان `/van-sales/management` يعرض:
       - بطاقات KPI: معدل الضرب (Strike-Rate %)، إجمالي الزيارات، الزيارات الإيجابية الناجحة، الزيارات المخترقة للسياج، والزيارات السلبية.
       - جدول زيارات المتاجر مع إظهار أوقات الدخول والخروج وزمن المكوث بالدقائق وشارات التحقق الجغرافي.
       - جدول مسح الثلاجات والتسويق التجاري وفحص درجات الحرارة ونقاء الثلاجة وأسعار المنافسين.
       - عارض مسار الخبز والتحركات اللحظية (Live Breadcrumbs Trail Visualizer) للمناديب.
  6. **قاعدة البيانات والهجرة:**
     - هجرة `2040000000222_fmcg_field_execution_suite.ts` أضافت 3 جداول متخصصة مع فهارس أداء مركبة:
       - `van_store_visits`: توثيق الحضور والانصراف، الإحداثيات، السياج، زمن المكوث، أسباب عدم البيع، وجرد الرفوف.
       - `van_trade_marketing_surveys`: فحص الثلاجات والأصول، النظافة، الحرارة، حصرية العرض، وأسعار المنافسين.
       - `van_rep_live_breadcrumbs`: تتبع مسار المندوب اللحظي (خط العرض، خط الطول، السرعة كم/س، ومستوى البطارية).
  7. **الاختبار والتحقق الحسابي:**
     - اختبارات نقية شاملة لجميع صيغ هافرسين، السياج، زمن المكوث، ومعدل الضرب بنسبة 100% عبر:
       `backend/test/critical/van-fmcg-visit-execution.spec.ts` (5/5 اختبارات ناجحة).
* **الملفات المنفذة:**
  - `backend/src/database/migrations/2040000000222_fmcg_field_execution_suite.ts`
  - `backend/src/database/database.types.ts`
  - `backend/src/modules/delivery-reps/fmcg-visit-execution.engine.ts`
  - `backend/src/modules/delivery-reps/services/van-field-execution.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.controller.ts`
  - `backend/src/modules/delivery-reps/delivery-reps.module.ts`
  - `frontend/src/features/delivery-reps/utils/escpos-printer.util.ts`
  - `frontend/src/features/delivery-reps/offline/van-offline-scope.ts`
  - `frontend/src/features/delivery-reps/offline/van-sales-offline.db.ts`
  - `frontend/src/features/delivery-reps/offline/van-sync.engine.ts`
  - `frontend/src/features/delivery-reps/api/van-sales.api.ts`
  - `frontend/src/features/delivery-reps/components/VanSalesReceiptModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanStoreInventoryModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanTradeSurveyModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanItineraryTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanVisitsTrackingAdminTab.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesAdminManagementPage.tsx`
  - `backend/test/critical/van-fmcg-visit-execution.spec.ts`

---


<!-- migrated:cap-281:end -->

<a id="cap-282"></a>
<!-- migrated:cap-282:start -->
## 238. جناح السوق المصري المتخصص لشركات التوزيع وسيارات الفان FMCG (Egyptian FMCG Van Sales Suite: InstaPay Segregation, Digital Signature on Glass, Live Target Booster & Field Damaged Goods Swap)
* **الحالة / الإنجاز:** 🟢 مكتمل ومتحقق ومختبر حسابياً وتشغيلياً بنسبة 100% (أكتوبر 2026).
* **المسار:** شاشة المندوب الميداني `/driver` (تبويب خط السير مع بلاطة "استبدال تالف / كسر"، عداد التارجت والعمولة الحية في الهيدر، خيارات الدفع عبر إنستاباي والمحافظ الإلكترونية، ولوحة التوقيع الحي بالأصبع وهوية المستلم عند اعتماد الفاتورة) وشاشة تصفية اليومية `/van-sales/management` و `/driver` (عزل تحويلات إنستاباي عن كاش المندوب).
* **الهدف:** تلبية المتطلبات الحرجة والحتمية لشركات توزيع الأغذية والمشروبات والسلع الاستهلاكية سريعة الدوران (FMCG) في السوق المصري، والتي تتفوق بها المنظومة تفوقاً تاماً ومحكماً:
  1. **المدفوعات الإلكترونية عبر إنستاباي والمحافظ والمحافظة على النقدية الورقية (InstaPay & Mobile Wallets Segregation):**
     - عزل مالي تام لمبيعات وتحصيلات إنستاباي وفودافون كاش عن النقدية الورقية المحصلة في يد المندوب (`cash_collected` / `expectedCashToRemit`).
     - تسجيل رقم المرجع البنكي للتحويل (`transfer_reference`) وصورة إيصال التحويل (`transfer_receipt_url`).
     - تصفية العهدة اليومية تطالب المندوب حصرياً بالنقدية الورقية الفعلية في يده، مع إظهار بطاقة منفصلة للتحويلات البنكية المحققة عبر إنستاباي لتسويتها مركزياً مع حساب الشركة البنكي.
  2. **التوقيع الرقمي الحي وهوية المستلم (Digital Signature on Glass & Recipient Identity):**
     - لوحة توقيع إلكتروني تفاعلية (`VanSignaturePadModal.tsx`) تتيح توقيع مستلم البضاعة بإصبعه على شاشة الهاتف، وتخزين التوقيع كصورة متجهة مشفرة مرتبطة بالفاتورة.
     - تسجيل الاسم الثلاثي للمستلم، ورقم هاتفه، وصفته في المحل (صاحب المحل، شريك، مدير، كاشير، عامل مستلم).
     - توفير الحماية القانونية الكاملة للشركة من إنكار استلام البضاعة أو التهرب من سداد المبيعات الآجلة.
  3. **عداد التارجت والعمولة الحية في يد المندوب (Live Target & Commission Booster Widget):**
     - شريط تقدم ذكي وتفاعلي (`VanLiveTargetBoosterWidget.tsx`) يظهر للمندوب في أعلى شاشته نسبة تحقيق التارجت الشهري، والمبلغ المتبقي، ومعدل المبيعات اليومي المطلوب لإدراك الهدف.
     - احتساب فوري للعمولة النقدية المكتسبة حتى اللحظة ومكافأة تخطي التارجت بالجنيه المصري اعتماداً على محرك الشرائح النقي `rep-target.engine.ts` لتحفيز المندوب لزيادة قيمة مبيعاته عند كل محطة.
  4. **استبدال التالف والكسر والمعيب الفوري في الشارع (Instant Damaged Goods Field Swap):**
     - بلاطة سريعة في مركز إجراءات العميل ومودال تشغيلي متكامل (`VanDamagedSwapModal.tsx`) مع عدادات RTL قياسية (+ يميناً و - يساراً) لتبديل البضاعة التالفة أو المكسورة أو منتهية الصلاحية بمنتجات سليمة من الفان فورياً.
     - ترتيب الأقفال القانوني (Canonical Lock Order) بترتيب معرّفات الأصناف تصاعدياً وحجزها بهذا الترتيب لمنع حدوث تعليق أو أقفال ميتة (SQL Deadlocks).
     - محرك حساب الفارق المالي النقي (`evaluateDamagedSwap`): احتساب فارق القيمة بين التالف والبديل وتقييده آلياً على كشف حساب العميل (مديونية أو دائنية).
     - حركة مخزنية مزدوجة: خصم البديل من بضاعة السيارة الجاهزة للبيع (`van_swap_out`) وإضافة التالف كحركة تالفة (`van_swap_damaged_in`) مع توثيق سبب التلف بدقة في جدول `van_damaged_swaps`.
* **الملفات المنفذة:**
  - `backend/src/database/migrations/2040000000223_egypt_fmcg_instapay_signature_swap.ts`
  - `backend/src/database/database.types.ts`
  - `backend/src/modules/delivery-reps/van-trip-reconciliation.engine.ts`
  - `backend/src/modules/delivery-reps/van-sales.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.controller.ts`
  - `frontend/src/features/delivery-reps/api/van-sales.api.ts`
  - `frontend/src/features/delivery-reps/components/VanSignaturePadModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanDamagedSwapModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanLiveTargetBoosterWidget.tsx`
  - `frontend/src/features/delivery-reps/components/VanSaleCheckoutModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanItineraryTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanSettleTab.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`
  - `backend/test/critical/van-egypt-market-fmcg.spec.ts`


<!-- migrated:cap-282:end -->

<a id="cap-283"></a>
<!-- migrated:cap-283:start -->
## 239. حوكمة خطوط السير متعددة المناديب، صلاحيات المناديب الميدانية، وتخصيص إلزامية رمز المشرف (PIN) لتصفية الورديات من الإعدادات
* **الحالة / الجاهزية:** تم الإنجاز والتطبيق الشامل بنسبة 100% (أكتوبر 2026).
* **المسار:** شاشة تعديل العميل المحدثة (`CustomerEditorCard.tsx`)، ومودال إدارة المندوب وصلاحياته الميدانية (`UpsertDeliveryRepModal.tsx`)، وشاشة الإعدادات العامة للمبيعات والمخزون (`SalesInventorySettingsTab.tsx`)، ومركز إدارة الفان (`VanSalesAdminManagementPage.tsx`)، وتطبيق المندوب الميداني (`VanSalesMobilePage.tsx` / `VanSettleTab.tsx`).
* **الوصف والمزايا المنجزة:**
  1. **جدولة خطوط السير متعددة المناديب للعميل الواحد (Multi-Rep Route Scheduling Engine):**
     - تمكين إسناد أكثر من مندوب لنفس العميل في أيام مختلفة (مثلاً: مندوب أ يزور المحل الأحد والخميس، ومندوب ب يزوره الإثنين) وتخزينها بهيكل معياري في `metadata.rep_schedules`.
     - فلترة خط سير المندوب اليومي (`getDriverTodayItinerary`) بدقة طبقاً لليوم الفعلي وزيارة كل مندوب، ومنع ظهور عملاء الأيام الأخرى.
  2. **حوكمة وصلاحيات المناديب الميدانية (Field Delivery Rep Governance & Permissions):**
     - هجرة قاعدة البيانات `2040000000224_delivery_rep_permissions_and_metadata.ts` لإضافة حقلين معياريين `permissions JSONB` و `metadata JSONB` لجدول `delivery_representatives`.
     - 6 صلاحيات ميدانية دقيقة في مودال إنشاء وتعديل المندوب: تعديل خط السير، إضافة عملاء جدد، إلزامية الحضور بموقع GPS، تحصيل النقدية، البيع فوق سقف الائتمان، ومنح خصومات مع تحديد الحد الأقصى لنسبة الخصم.
  3. **التحكم المرن في إلزامية رمز المشرف (Supervisor PIN) للتصفية من الإعدادات:**
     - إضافة مفتاح إعداد نظامي `vanSettlementRequireSupervisorPin`:
       - عند التفعيل (`true`): يلزم إدخال الرمز السري للمشرف أو أمين الخزينة على هاتف المندوب لإبراء ذمته وتصفية الوردية واستلام الكاش طبقاً لقواعد فصل المهام (Maker-Checker).
       - عند التعطيل (`false`): يختفي حقل الـ PIN من تطبيق المندوب ويقفل المندوب ورديته مباشرة، وتتم مراجعة واستلام النقدية واعتمادها من شاشة المشرف في لوحة الإدارة.
     - تكامل الإعداد في مكانين رئيسيين: شاشة الإعدادات العامة (`SalesInventorySettingsTab.tsx`) ومودال سريع من هيدر مركز إدارة الفان (`VanSalesAdminManagementPage.tsx`).
  4. **نظام التوريد والجرد العمياني لكاش المناديب (Blind Cash Settlement):**
     - إضافة مفتاح إعداد نظامي `vanSettlementBlindMode` (معطل افتراضياً):
       - **النمط الشفاف (Transparent - الافتراضي):** يرى المندوب أرقام مبيعاته وتحصيلاته وصافي النقدية المتوقع تسليمها وزر "مطابقة المتوقع" لتسريع وتسهيل إغلاق اليومية الميدانية.
       - **النمط العمياني (Blind Cash Settlement):** يتم رقابياً حجب صافي النقدية المتوقعة، إخفاء زر "مطابقة المتوقع"، حجب مبالغ الكاش في كروت التصفية، وإلزام المندوب بعدّ وفرز النقدية الفعلية بيده وإدخالها، وتُحتسب فروقات العجز والزيادة آلياً في الخزينة دون كشفها للمندوب لمنع التستر على العجز أو الاستيلاء على الفائض النقدي (Anti-Skimming).
     - تكامل التفعيل والتعطيل بسلاسة من شاشة الإعدادات ومودال حوكمة الفان الإداري.
  5. **هندسة التصفية الميدانية فائقة التكيف (Ultra-Compact Mobile Layout & Adaptive Typography):**
     - وضع أزرار الإجراءات السريعة (تسجيل مصروف رحلة / حركة فوارغ) جنباً إلى جنب (50% / 50%) على سطر واحد مستحيل الالتفاف الرأسي عبر Flexbox.
     - ضبط سطر "الكاش الفعلي للتوريد" في سطر واحد ثابت مع زر المطابقة أو شارة الجرد العمياني الإلزامي، باستخدام دالة `clamp()` التكيفية لمنع تكسير رمز العملة `(ج.م)` على أي مقاس شاشة موبايل.
* **الملفات المنفذة:**
  - `backend/src/database/migrations/2040000000224_delivery_rep_permissions_and_metadata.ts`
  - `backend/src/database/database.types.ts`
  - `backend/src/modules/delivery-reps/services/van-routes.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.controller.ts`
  - `backend/src/modules/delivery-reps/dto/upsert-delivery-rep.dto.ts`
  - `frontend/src/features/delivery-reps/api/van-sales.api.ts`
  - `frontend/src/features/delivery-reps/components/VanSettleTab.tsx`
  - `frontend/src/features/delivery-reps/components/VanCustomerStatementModal.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesAdminManagementPage.tsx`
  - `frontend/src/features/settings/schemas/settings.schema.ts`
  - `frontend/src/features/settings/components/forms/tabs/SalesInventorySettingsTab.tsx`
  - `frontend/src/types/domain-models/settings.ts`
  - `frontend/src/features/customers/components/CustomerEditorCard.tsx`
  - `frontend/src/shared/components/delivery-reps/UpsertDeliveryRepModal.tsx`


<!-- migrated:cap-283:end -->

<a id="cap-284"></a>
<!-- migrated:cap-284:start -->
## 240. المركز المالي وكشف حساب المناديب والربط الآلي مع مسير الرواتب (Rep Financial Ledger, Variance Settlement Hub & HR Payroll Bridge)
* **الحالة / الجاهزية:** تم الإنجاز والاعتماد بنسبة 100% (أكتوبر 2026).
* **المسار:** مركز إدارة سيارات التوزيع وأسطول الفان (`/inventory/van-sales`) ➔ تبويب "تسويات وحسابات المناديب" (`VanFinancialLedgerAdminTab.tsx`).
* **الدافع والمشكلة المحلولة:**
  - القضاء التام على البحث اليدوي والجمع بالآلات الحاسبة عن عجوزات أو مكافآت كل رحلة على حدة من جدول الرحلات العام.
  - توفير كشف حساب مالي مركزي وموحد يجمع كل ما يتعلق بذمة المندوب المالية (عجز كاش، عجز جرد مخزني، مكافآت تارجت، عمولات مبيعات، وسدادات نقدية).
  - الربط الآلي المحكم مع موديول الرواتب (HR Payroll) لترحيل العجوزات غير المسددة كاستقطاعات رسمية في مسير الشهر بضغطة زر واحدة.
* **المزايا والوظائف المنجزة:**
  1. **شريط مؤشرات الأداء المالي المركزي (Enterprise 5-KPI Strip):**
     - بطاقة إجمالي العجوزات المعلقة (مطالب بها المناديب ولم تسدد).
     - بطاقة المبالغ المسددة نقداً بالخزينة بموجب سندات قبض رسمية.
     - بطاقة العجوزات المرحلة لمسير الرواتب ومثبتة كاستقطاعات معتمدة.
     - بطاقة إجمالي العمولات ومكافآت التارجت المستحقة للمناديب.
     - بطاقة صافي رصيد الذمة المعلقة (Net Rep Balance).
  2. **فلترة وتحليل شامل لكل مندوب (Per-Rep Ledger & Summary Breakdown):**
     - إمكانية استعراض الموقف المالي العام لكافة المناديب في بطاقات ملخصة، أو تصفية كشف حساب تفصيلي لمندوب محدد.
     - فلترة بالحالة (المعلقة فقط / المسددة بالخزينة / المرحلة للرواتب / المعفاة إدارياً) وبالفترة الزمنية (من - إلى) وبحث نصي فوري.
  3. **جدول الحركات المالي التفصيلي (Detailed Financial Ledger):**
     - تاريخ ووقت الحركة، اسم المندوب وربطه بالموظف في HR، رقم الرحلة والمركبة، نوع الحركة بكبسولات ملونة، المبلغ، البيان والمبرر، حالة التسوية ورقم سند القبض أو شهر المسير.
  4. **إجراءات التسوية الذكية المباشرة (Smart 1-Click Settlement Actions):**
     - **سداد نقدي بالخزينة (Cash Handover):** نافذة منبثقة تثبت استلام المبلغ نقداً في الخزينة وتولد رقم سند قبض رسمي وفق دستور الترقيم الموحد (`REC-YYMMDD-XXXX`) وتصفر العجز فوراً.
     - **إعفاء وتسوية إدارية (Waiver):** إعفاء المندوب بنسبة العجز المقبولة أو بمبرر تشغيلي معتمد وتسجيل الملاحظات وهوية المشرف المعتمد.
     - **قيد مكافأة / بونص تارجت للمندوب:** إضافة مكافأة تميز أو عمولة بيع لحساب المندوب وتظهر في كشف حسابه.
  5. **الكوبري الآلي مع الرواتب والأجور (Automated HR-Payroll Bridge):**
     - تمكين التحديد الفردي أو الجماعي (Bulk Selection) للعجوزات المعلقة وترحيلها لمسير رواتب شهر محدد (مثال: `2026-10`).
     - مطابقة المندوب مع جدول الموظفين `hr_employees` وتحديث حالة البنود إلى `pushed_to_payroll` وتثبيتها للاستقطاع الرسمي من الراتب.
* **الملفات المنفذة:**
  - `backend/src/database/migrations/2040000000225_van_rep_financial_ledger_and_settlements.ts`
  - `backend/src/database/database.types.ts`
  - `backend/src/modules/delivery-reps/van-sales.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.controller.ts`
  - `frontend/src/features/delivery-reps/api/van-sales.api.ts`
  - `frontend/src/features/delivery-reps/components/VanFinancialLedgerAdminTab.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesAdminManagementPage.tsx`


<!-- migrated:cap-284:end -->

<a id="cap-285"></a>
<!-- migrated:cap-285:start -->
## 241. درع الحماية اللحظي ومنع تكرار الفواتير والتحصيلات في مبيعات الفان الميدانية (Van Sales Concurrency, Deduplication & Idempotency Shield)
* **الحالة / الجاهزية:** تم الإنجاز والاعتماد بنسبة 100% (أكتوبر 2026).
* **المسار:** شاشة المندوب الميداني `/driver` وتطبيق الفان سيلز والباك إند `van-sales.service.ts`.
* **القدرات التشغيلية والتقنية:**
  1. **قفل الواجهة الفوري المتزامن (Instant Synchronous UI Lock):**
     - إضافة حارس فوري `isCheckoutProcessingRef` و `isCollectionProcessingRef` ينشطان في زمن 0ms بمجرد اللمس، وقبل البدء في طلب إحداثيات الـ GPS غير المتزامن (`navigator.geolocation.getCurrentPosition`).
     - تعطيل أزرار التأكيد فوراً وتحويل النص إلى `جاري الإصدار...`، مع حظر نقري مزدوج (Double-Tap) في `VanSaleCheckoutModal.tsx` و `VanSalesMobilePage.tsx`.
     - توليد مفتاح معاملة فريد حتمي (`clientTxId`) لكل محاولة بيع أو تحصيل وإرساله مع حمولة الطلب.
  2. **قفل التوازي اللحظي في السيرفر (In-Flight Concurrency Promise Lock):**
     - خريطة وعود قيد المعالجة `inFlightSalePromises` و `inFlightCollectionPromises` تشارك نفس الوعد فوراً لأي طلبين متزامنين بنفس السلة والمندوب والعميل حتى لو وصلا بفارق أجزاء من الثانية (Milliseconds)، وإرجاع نفس الفاتورة المحفوظة دون تكرار أي قيد أو خصم مخزون.
  3. **حائط صد التكرار السريع في الذاكرة وقاعدة البيانات (Rapid-Duplicate Safeguard):**
     - تخزين كاش محلي سريع للعمليات الناجحة في الذاكرة لمدة 30 ثانية.
     - فحص أمني في قاعدة البيانات والذاكرة يمنع تكرار أي فاتورة أو سند قبض مالي لنفس المندوب والرحلة والعميل خلال 5 ثوانٍ، وإرجاع نتيجة الفاتورة المسجلة.
* **الملفات المنفذة:**
  - `frontend/src/features/delivery-reps/components/VanSaleCheckoutModal.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`
  - `backend/src/modules/delivery-reps/van-sales.service.ts`


<!-- migrated:cap-285:end -->

<a id="cap-286"></a>
<!-- migrated:cap-286:start -->
## 242. جناح المشاركة الفورية عبر واتساب لفواتير الميدان وكشوف حسابات العملاء (Van Sales Direct WhatsApp Sharing & One-Click Statement Dispatch)
* **الحالة / الجاهزية:** تم الإنجاز والاعتماد بنسبة 100% (أكتوبر 2026).
* **المسار:** شاشة المندوب الميداني `/driver` (نافذة إتمام الفاتورة `VanSaleCheckoutModal.tsx`، نافذة الإيصال الميداني `VanSalesReceiptModal.tsx`، وسجل فواتير اليومية `VanSalesHistoryTab.tsx`، ونافذة كشف حساب العميل `VanCustomerStatementModal.tsx`).
* **القدرات التشغيلية والتقنية:**
  1. **التفعيل التلقائي للمشاركة المباشرة فور الإصدار (Auto-Share WhatsApp Toggle):**
     - إضافة مفتاح تشغيلي ذكي `autoShareWhatsApp` في نافذة السداد الميداني `VanSaleCheckoutModal.tsx` يُفعل تلقائياً عند توفر هاتف العميل، لفتح محادثة واتساب فورية وإرسال الفاتورة بنقرة واحدة بمجرد اعتمادها.
  2. **بطاقة إرسال واتساب السريعة ونسخ الحافظة في إيصال الفاتورة (Instant WhatsApp Share Card):**
     - بطاقة مخصصة في نافذة الإيصال `VanSalesReceiptModal.tsx` تعرض خانة رقم هاتف العميل مع زر مباشر عالي الوضوح (`#16a34a`) وزر إضافي "نسخ النص" لنسخ تفاصيل الفاتورة فورياً ومشاركتها عبر أي وسيلة.
     - تشغيل تلقائي ذكي يحمي من حظر النوافذ المنبثقة وينسق الرقم طبقاً للمعيار المصري عبر `cleanWhatsAppPhone`.
  3. **قالب نصي منسق واحترافي وشامل (Structured WhatsApp Invoice Template):**
     - تنسيق الفاتورة بدقة مع دعم اسم المنشأة، رقم الفاتورة وتاريخها بالدقيقة، كود واسم العميل، اسم المندوب ورقم السيارة، تفقيط البنود مع الوحدات (كرتونة/قطعة) وأسعارها وخصوماتها، شارات البونص المجاني `[بونص مجاني 0.00]`، إجمالي الفاتورة، طرق السداد وتفاصيل إنستاباي/فودافون كاش، وإجمالي الرصيد المتبقي على حساب العميل.
  4. **مشاركة ونسخ كشف حساب ومطابقة الرصيد بنقرة واحدة (One-Click Customer Statement Dispatch):**
     - تمكين المندوب في `VanCustomerStatementModal.tsx` من إرسال كشف الحساب ومطابقة الرصيد وأمانات الفوارغ وآخر فواتير وسندات تحصيل لواتساب العميل أو نسخ النص بضغطة زر.
* **الملفات المنفذة:**
  - `frontend/src/features/delivery-reps/utils/van-sales-receipt.utils.ts`
  - `frontend/src/features/delivery-reps/components/VanSalesReceiptModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanSaleCheckoutModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanCustomerStatementModal.tsx`
  - `frontend/src/features/delivery-reps/components/VanSalesHistoryTab.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`
  - `frontend/src/features/delivery-reps/utils/van-sales-receipt.spec.ts`


<!-- migrated:cap-286:end -->

<a id="cap-287"></a>
<!-- migrated:cap-287:start -->
## 243. حوكمة أذونات شحن البضاعة ومنع تكرار الطلبات المعلقة مع استرجاع الأصناف ودعم الشحن الإضافي (Van Single Pending Requisition Governance, Cancellation Recovery & Supplementary Load Support)
* **الحالة / الجاهزية:** تم الإنجاز والاعتماد بنسبة 100% (أكتوبر 2026).
* **المسار:** شاشة المندوب الميداني `/driver` (بوابة التحميل `DriverNewLoadRequisitionView.tsx`، شاشة التوزيع `VanSalesMobilePage.tsx`) ولوحة الإدارة `VanLoadRequisitionsAdminTab.tsx` ومحرك الباك إند `van-requisitions.service.ts` و `van-sales.service.ts`.
* **المشكلة المعالجة:**
  - كان بإمكان المندوب إرسال عدة أذونات تحميل متتالية في نفس اليوم تظل جميعها بحالة معلقة (`pending`) وتغرق شاشة المشرف بطلبات متكررة ومتضاربة.
  - عند رغبة المندوب في تعديل الكميات أو إضافة صنف بعد إرسال الطلب، لم تكن لديه وسيلة لسحب أو إلغاء الطلب المعلق، مما كان يدفعه لإرسال طلب جديد إضافي من الصفر.
  - عند قيام المشرف باعتماد طلب تحميل لمندوب لديه بالفعل رحلة يومية مفتوحة في الميدان، كان النظام يفشل برسالة خطأ (`TRIP_ALREADY_OPEN`) بدلاً من إضافة البضاعة كشحن إضافي (استعواض أثناء اليوم).
* **القدرات التشغيلية والتقنية:**
  1. **قاعدة الإذن المعلق الواحد الصارمة (Single Pending Requisition Invariant):**
     - إضافة قفل تشغيلي حاسم في السيرفر `submitLoadRequisition` يمنع المندوب من إرسال أي إذن تحميل جديد إذا كان لديه طلب سابق بحالة `pending` قيد انتظار مراجعة المشرف، ويعيد خطأ تشغيلياً صريحاً (`PENDING_REQUISITION_EXISTS`).
  2. **إلغاء الطلب المعلق واسترجاع الأصناف بنقرة واحدة (Driver Requisition Cancellation & Items Recovery):**
     - توفير نقطة نهاية آمنة `@Delete('requisitions/:id')` و `@Post('requisitions/:id/cancel')` تمكّن المندوب من إلغاء طلبه المعلق بنفسه.
     - عند الإلغاء، يقوم السيرفر بحذف السجل المعلق وإرجاع مصفوفة الأصناف السابقة `previousItems` مع المستودع والملاحظات، ليقوم الفرونت إند تلقائياً بإعادة تعبئتها في سلة التحميل دون إجبار المندوب على إعادة اختيار الأصناف من الصفر.
  3. **بانر تنبيهي ذكي وتعديل فوري في شاشات المندوب (Pending Requisition Alert & Action Banner):**
     - إضافة بانر تحذيري كهرماني مؤسسي في أعلى شاشة `DriverNewLoadRequisitionView.tsx` يوضح رقم الطلب المعلق وحالته، مع زر بارز «إلغاء الطلب المعلق وتعديل الأصناف» يسترجع الأصناف فوراً إلى السلة، مع تحويل أزرار الإرسال إلى زر الإلغاء والتعديل طالما يوجد طلب معلق.
     - إضافة زر إلغاء وتجهيز مباشر في بطاقات الأذونات المعلقة بشاشة المندوب `VanSalesMobilePage.tsx`.
  4. **دعم الشحن الإضافي والاستعواض على الرحلات المفتوحة (Supplementary Load on Active Open Trips):**
     - ترقية محرك الاعتماد والصرف `approveAndDispatchRequisition` في `van-sales.service.ts`: إذا كان لدى المندوب رحلة مفتوحة بالفعل، لا يتم رفض العملية، بل يتم نقل المخزون من المستودع إلى سيارة المندوب طبقاً لترتيب الأقفال القياسي (`Canonical Lock Order`) وتحديث حقل `loaded_amount` بالزيادة وتوليد القيد المحاسبي إن وُجد، وربط الإذن بالرحلة المفتوحة بحالة `dispatched` وعلم `isSupplementary: true`.
     - إشعار المشرف في لوحة الإدارة برسالة نجاح واضحة: «تم اعتماد وصرف البضاعة وتحميل السيارة بنجاح كشحن إضافي على الرحلة المفتوحة #X».
* **الملفات المنفذة:**
  - `backend/src/modules/delivery-reps/services/van-requisitions.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.service.ts`
  - `backend/src/modules/delivery-reps/van-sales.controller.ts`
  - `frontend/src/features/delivery-reps/api/van-sales.api.ts`
  - `frontend/src/features/delivery-reps/hooks/useDriverLoadRequisition.ts`
  - `frontend/src/features/delivery-reps/components/DriverNewLoadRequisitionView.tsx`
  - `frontend/src/features/delivery-reps/components/VanLoadRequisitionsAdminTab.tsx`
  - `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`


<!-- migrated:cap-287:end -->

---

### تحديث تشغيلي — تقوية مسارات عمل مود `wholesale_van` اليومية (Wave 1 & Wave 2 — 2026-12-02)
- **الحالة:** منفّذ في الكود (التحقق الآلي مؤجل إلى GitHub Actions CI وفق توجيه المستخدم).
- **Wave 1 (حرج `#1`–`#7` — كوميت `9603793ec`):** إغلاق الازدواج المحاسبي والدرجي لمبيعات وتحصيلات POS على الرحلات المفتوحة، تسوية الرحلات لغير P10 وربط الفرع، إتاحة قفل الرحلة من الموبايل (`VanSettleTab`) ولوحة المشرف (`AdminSettleTripModal`) مع دقة محرك التقسيم اليومي، إدراج `van_field_returns` المعتمدة في تقارير الربح والملخصات اليومية، وعزل صلاحيات المناديب وقوائم الأسعار وبوابة F12.
- **Wave 2 (عالي `#8`–`#13`, `#15`, `#18` باك إند):**
  - إظهار `price-lists` في سايدبار `wholesale_van`، دعم قواعد التصنيف و`markup_cost` و`min_quantity` بوحدات الأساس، وعرض السعر الفعلي لقائمة الأسعار قبل التأكيد في كل من الكاشير (`usePosWorkspace.ts`) وموبايل الفان (`useVanSale.tsx` / `get-active-trip.service.ts`).
  - إصلاح المرتجعات الميدانية (`van-returns/*`, `post-van-field-return.slice.ts`, `cancel-sale.service.ts`, `returns-sale-return.service.ts`): دعم رد الكاش الكامل لفواتير POS النقدية والفواتير المخصومة والخاضعة للضريبة مع عكس ضريبة `2120`، تصحيح تكلفة الكراتين التالفة (`qty * unitMultiplier * costPrice`)، ومزامنة كميات المرتجعات ومنع إلغاء الفواتير المرتجعة ميدانياً.
  - إتاحة PIN المشرف ومعاينة خصم الكاش التلقائي (`cashDiscountPercent`) قبل التأكيد في الكاشير (`PosCheckoutDialog`, `PosTotalsBreakdown`) وموبايل الفان (`VanSaleCheckoutModal`, `CollectionActiveBox`).
  - تفعيل عزل `assigned_rep_ids` من اليوم الأول (`rep-route-gate.ts`, `rep-scoped-reads.slice.ts`)، تطبيع أرقام الهواتف المصرية في ربط المندوب بالمستخدم (`rep-linked-user.util.ts`)، فرض سقف خصم المندوب لكل سطر وصلاحياته في الكاشير (`compute-totals-and-gates.ts`)، وتعميم `cashDiscountAmount` في الفان على كل طرق الدفع.
  - جعل صرف أذون التحميل ذرياً بالكامل داخل معاملة واحدة مقفلة بـ `FOR UPDATE` (`van-requisition-dispatch.service.ts`, `trip-open-load.service.ts`)، ونقل دفعات `inventory_batches`/`pharmacy_batches` (FEFO) في مناقلات الفان (`van-transfers.service.ts`) وتحويلات الترانزيت (`stock-transfer-trace.helper.ts`).
- **Wave 3 (`#14`, `#16`, `#17`, `#19`, `#20` — 2026-12-02):**
  - **#14:** الحفاظ على تاريخ البيع الفعلي (`created_at` و`doc_no`) لمبيعات الأوفلاين في الكاشير (`insert-sale-and-stock.ts`) مقيّداً بـ `<= serverSyncAt`، مع بقاء `received_at` والقيود والوردية والعروض بتوقيت السيرفر.
  - **#16:** قصر `getRepLifetimeReport.totalDue` على العهدة النقدية غير المسواة وعرض جدولي `dueByDay` و`targetsHistory` في `DeliveryRepPerformance.tsx`؛ خصم ضريبة المبيعات ومرتجعات الفان المعتمدة وتكلفتها من ربح الموظفين (`reports-admin.service.ts`)؛ تفعيل فلتر المندوب (`deliveryRepId`) في صافي الربح وأعمار الديون وعرض ملخص مبيعات المناديب ومشتريات الموردين (`/api/reports/rep-supplier-summary`).
  - **#17:** فصل استثناء `cashDrawer` عن `pos` وقراءة `posGrantedByOverride` فوراً في السايدبار والموبايل (`app-shell.tsx`, `use-visible-navigation-items.ts`, `get-mobile-bottom-nav-config.ts`, `get-mobile-quick-actions-config.ts`) وإدراج شاشة دفعات الصلاحية FEFO (`/inventory/batches`) في قائمة المخزون.
  - **#19 & #20:** ضبط فلاتر التاريخ في قراءات المندوب وسجل فواتير الموبايل بتوقيت المنشأة (`tenantDayStartInstant`/`tenantDayEndInstant`)، تمرير `unitMultiplier` وزر «المخصومة فقط» في `VanSalesHistoryTab.tsx`، عرض الرصيد السابق/الحالي على فواتير A4 (`sales-query.service.ts`, `template-totals.ts`)، وإصدار باركود CODE128 في ريسيت البلوتوث (`escpos-printer.util.ts`) مع تمرير رصيد العميل عند إعادة الطباعة.

---

### تطبيق أندرويد مستقل لمندوب الفان + جسر طابعات البلوتوث الأصلي (Dedicated Van Rep Android APK & Native Bluetooth ESC/POS Bridge — 2026-12-07)
- **الحالة:** منفّذ في الكود ومختبر على مستوى اختبارات الوحدة للواجهة (`native-printer.util.spec.ts`: 10/10 اختبارات ناجحة بتاريخ 2026-12-07 على فرع العمل فوق `c240ffe42`)؛ بناء الـ APK الكامل جاهز عبر GitHub Actions (`build-van-rep-apk.yml`) بعد الدفع والنشر على الساس.
- **الثوابت الحاكمة:** `INV-VANREP-SHELL-1` (حصر التطبيق في بوابة مندوب الفان فقط) و `INV-VANREP-PRINTER-BRIDGE-1` (جسر الطباعة البلوتوث الأصلي `window.VanPrinter`).
- **الملفات المنفذة والداعمة:**
  - **غلاف الأندرويد وجسر البلوتوث:** `frontend/android/app/build.gradle` (flavor `vanRep` بمعرّف مستقل `com.zsystems.pos.vanrep` واسم «مندوب الفان» في `frontend/android/app/src/vanRep/res/values/strings.xml`)، `frontend/android/app/src/main/java/com/zsystems/pos/MainActivity.java`، `frontend/android/app/src/main/java/com/zsystems/pos/VanPrinterBridge.java`، `frontend/android/variables.gradle` (`minSdkVersion = 23`)، `frontend/android/gradle.properties`، `frontend/android/app/proguard-rules.pro`، `frontend/android/gradlew`، `frontend/android/gradlew.bat`، وأيقونات `mipmap-*`.
  - **عزل المسارات وواجهة الطابعة الأصلية بالفرونت:** `frontend/src/lib/van-rep-shell.ts`، `frontend/src/app/router/root-router.tsx` (`vanRepShellRoutes`)، `frontend/src/features/delivery-reps/components/VanSalesLogin.tsx`، `frontend/src/features/delivery-reps/pages/VanSalesMobilePage.tsx`، `frontend/src/features/delivery-reps/utils/native-printer.util.ts`، `frontend/src/features/delivery-reps/components/VanSalesReceiptModal.tsx`، واختبارات الوحدة `frontend/src/features/delivery-reps/utils/native-printer.util.spec.ts`.
  - **مسار بناء الـ APK السحابي:** `.github/workflows/build-van-rep-apk.yml` (`workflow_dispatch` على `ubuntu-latest` مع JDK 17 و Android SDK 34).
- **المعمارية والقدرات:**
  1. **تحديث تلقائي من الساس + عمل كامل أوفلاين (Live SaaS + Underground Offline):** يفتح التطبيق رابط الساس المباشر `https://app.zsystemai.com/van-sales?van-rep-shell=1` مع تفعيل `CookieManager` و `ServiceWorkerController` (Workbox `/sw.js`) وتبديل ديناميكي لوضع الكاش (`LOAD_DEFAULT` عند الاتصال للحصول على كل تحديثات الساس تلقائياً بدون إعادة تثبيت APK، و `LOAD_CACHE_ELSE_NETWORK` عند انقطاع الشبكة) بالإضافة إلى قاعدة البيانات المحلية `zsystems_van_sales_offline_db` (IndexedDB) للعمل الكامل والبيع والطباعة والمزامنة اللاحقة بدون إنترنت.
  2. **إغلاق تام على بوابة الفان فقط (3-Layer Lock):** قفل أصلي في `MainActivity.shouldOverrideUrlLoading` + قفل راوتر `vanRepShellRoutes` في `root-router.tsx` (بما يعتمد على إشارة `window.VanPrinter.isVanRepOnly()` حتى لو تم مسح التخزين المحلي) + إخفاء روابط `/driver` و `/hub` و `/inventory/van-sales` داخل وضع التطبيق، مع تمرير روابط الهاتف والواتساب والخرائط لتطبيقاتها الأصلية.
  3. **توافق واسع مع طابعات البلوتوث الحرارية ESC/POS:** دعم Classic SPP (بآلية اتصال ثلاثية المراحل: Secure SPP ثم Insecure SPP ثم RFCOMM Channel 1 لتغطية XPrinter و Rongta و MTP و ZJ و Goojprt و Epson و Bixolon) + BLE GATT (مع تفاوض ديناميكي لحجم MTU ومسح كافة الخدمات القابلة للكتابة) + إعادة اتصال تلقائي عند استيقاظ الطابعة، مع طباعة عربية عبر Android `StaticLayout` بـ `TextDirectionHeuristics.RTL` كصورة 1-bit Raster (`GS v 0`) تعمل على أي طابعة ESC/POS بمقاس 80mm أو 58mm بدون الاعتماد على خطوط الطابعة الداخلية.
- **القيود ومتطلبات التشغيل:**
  - يلزم فتح التطبيق مرة واحدة مع اتصال بالإنترنت (بداية اليوم) لتسجيل الدخول وتنشيط الـ Service Worker وتخزين نسخة الرحلة والبضاعة والعملاء في IndexedDB، وبعدها يعمل بالكامل أوفلاين.
  - طابعات الملصقات التي لا تدعم بروتوكول ESC/POS (مثل طابعات TSPL/ZPL فقط) أو الطابعات المصغرة المغلقة ببروتوكولات خاصة (مثل Phomemo/PeriPage) خارج نطاق ESC/POS.
  - يتطلب نشر تحديثات الفرونت على `app.zsystemai.com` لظهور لوحة الطابعة الأصلية وقفل المسارات داخل الـ APK.

---

### إصلاح اتساق مديونية العملاء وحساب 1130 عند تعديل/إلغاء فواتير الفان (Van Sale AR Partner Attribution & Post-Edit Subledger Parity — 2026-12-11)
- **الحالة:** منفّذ في الكود ومثبّت باختبار حرج (`van-sale-credit-edit-subledger.spec.ts` مربوط في `critical-specs.json` و`backend/package.json`).
- **مراجع التنفيذ:**
  - `backend/src/modules/sales/services/sales-edit-and-cancel/sales-edit-and-cancel-types.ts` (`resolveSalePriorCustomerDebtAndRepCash`)
  - `backend/src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts`
  - `backend/src/modules/sales/services/sales-edit-and-cancel/cancel-sale.service.ts`
  - `backend/src/modules/sales/services/sales-edit-and-cancel/adjust-sale-payments.service.ts`
  - `backend/src/modules/accounting/services/sales-returns-posting/post-sale.ts`
  - `backend/src/modules/accounting/services/sales-returns-posting/post-sale-edit.ts`
  - `backend/src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts`
- **السلوك المحمي:**
  - فصل مديونية العميل الفعلية (`oldCustomerDebt`) عن العهدة النقدية لدى المندوب (`oldRepCash`) قبل عكس `customer_ledger` / `customers.balance` في `updateSale` و`cancelSale` و`adjustSalePayments`، ومنع تحويل فاتورة فان نقدية مسواة إلى آجل كامل (`credit`) عند تعديلها بالزيادة (تتحول إلى `split`/`mixed` بالفرق غير المسدد فقط، مع بقاء عهدة المندوب `1130/none` صفرية).
  - احتساب صافي `customer_ledger` (`SUM(amount)` على `sale_credit` و`sale_cancel_restore`) في `postSale` و`postSaleEdit` لفواتير الفان المجزأة، ومواءمة سطر الكاش على رحلة الفان (`van_trip_id`) في `postSaleEdit`.
  - إغلاق فاشل (`CREDIT_REQUIRES_CUSTOMER` / `VAN_CREDIT_CUSTOMER_REQUIRED`) ضد إنشاء أو ترحيل فاتورة فان آجلة أو مجزأة بجزء آجل بدون `customer_id` صالح، لضمان عدم نزول `partner_id = NULL` على سطر مديونية العميل `1130`.
- **أدلة التحقق (2026-12-11):**
  - اجتياز `van-sale-credit-edit-subledger.spec.ts` (6 حالات تشمل الآجل `770 -> 1540`، النقدي الميداني المسوّى `770 -> 1540`، المجزأ `300+470 -> 300+1240`، تغيير العميل، إلغاء النقدي وحراس العميل المفقود، والتحصيل الميداني الجزئي والكلي) مع `CUSTOMER_GL_SUBLEDGER: count === 0` و`CUSTOMER_LEDGER_CACHE: count === 0` عبر `AccountingIntegrityService`.
  - اجتياز `sale-edit-van-trip-open`, `accounting-commercial-posting`, `sales-writer-cancel-edit`, `accounting-integrity-4b1`, `van-field-sale-tax-optional`, `van-field-sale-wholesale-price`, `van-field-sale-unit-multiplier`, `van-sales-claude-audit`, `van-sales-deep-adversarial-all-modes`, وحراس `financial-tables-writes`, `project-maps`, `file-size-cap-guard`, `phase1-final-s9-test-file-wiring`, `rep-product-edit-gate-f12`, `phase1-cleanup-as-any-reduction`, و`tsc --noEmit` + `eslint` + `prettier --check` على الملفات المعدّلة غير المستثناة.
- **ملاحظات/قيود:**
  - حارس `module-boundary.spec.ts` يجتاز كامل قسم الباك إند (0 حواف مضافة)، بينما يفشل في قسم الفرونت إند بسبب حافة مسبقة `audit->accounting` في كوميت `025f3c65d` خارج نطاق هذا الإصلاح.
  - لا يُعدل هذا الإصلاح السجلات التاريخية المفسَدة مسبقاً على الإنتاج قبل نشر الكود (تعالج بتسوية محاسبية/إصلاح بيانات منفصل إن لزم).

### حزمة (2): المرتجعات والتالف والبونص وما بعد التصفية والعمولات (2026-12-17)
- **الحالة:** منفّذة في الكود، غير ملتزمة بعد — بانتظار بوابات المالك على جهازه قبل الالتزام والرفع.
- **السلوك المحمي:** تجميع سطور المرتجع الميداني المكررة ومطابقة الصنف بسطر الفاتورة؛ التالف والمنتهي وعيب التصنيع لا يرجع أبداً لمخزون صالح للبيع (موقع تالف نشط على فرع الفان ثم أي موقع تالف نشط ثم رفض صريح) ويُحجر بالتكلفة المجمدة مدين مخزون 1140 دائن تكلفة 5100؛ سقف رد النقد بصافي المدفوع فعلياً بعد المرتجعات السابقة، وعهدة المندوب بالصافي بعد مصروفات الرحلة؛ استبدال التالف مرتبط بعميل وفاتورة فعلية مع قيد تكلفة واحدة وقفل حالة ذري؛ بونص BOGO من الكمية المدفوعة فقط؛ فواتير رحلة متصفية مقفلة عن التعديل والإلغاء وتعديل الدفع من كل الشاشات، ومصروفات الرحلة ذرية تحت قفل الرحلة؛ عمولة المندوب بمطالبة فريدة لكل شهر استحقاق (هجرة 0362) تمنع الصرف المزدوج مع بقاء الصرف الجزئي؛ المتوقع السالب في التسوية مستحق للمندوب دائن 1160 لا إيراد 7100؛ التنازل عن عجز الكاش يقفل 1160 بقيد 7200، وخصم المرتبات يقفله بدلو مستقل دائن 1160 دون تخفيض مصروف المرتبات.
- **أدلة التحقق (2026-12-17):** `van-pack2-returns-damaged-swap.spec.ts` (18 فحصاً)، `van-pack2-bogo-settled-lock.spec.ts` (10 حالات)، `van-pack2-commission-settlement.spec.ts` (هجرة 0362 ذهاباً وإياباً على PGlite + عمولة + تسوية + تنازل + رواتب)، وتحديث `van-damaged-swap-journal` و`van-field-return-cogs-residual-mirror` و`sale-edit-van-trip-open` للسلوك الجديد.
- **قيود:** استرداد مصروفات الرحلة المستحق للمندوب يُصرف نقداً من دفتر المندوب، وترحيله للرواتب مرفوض عمداً حتى لا تُعاد مصروفته؛ حساب مصروف العمولة الحالي لم يتغير في هذه الحزمة.

### حزمة (3): دفتر المخزون ومصادر التحميل والدفعات والجرد والوحدات والحجر (2026-12-18)
- **الحالة:** منفّذة في الكود على فرع `van-bundle-3`، غير ملتزمة بعد — بانتظار بوابات المالك قبل الالتزام والرفع، وهجرة 0363 لم تُطبق على الإنتاج.
- **السلوك المحمي:** دفتر المخزون لا يصحح الفرق (drift) بصمت أبداً — القراءات للمعاينة فقط، صف الرصيد غير المخصص يُنشأ بصفر، والعداد العام يتحرك بمقدار الحركة فقط ويبقى الفرق ظاهراً للتسوية الصريحة؛ مصادر تحميل الفان مخازن تشغيلية فقط (رفض التالف والحجر والترانزيت وفان آخر وغير النشط بالاسم في الطلب والمراجعة والتنفيذ)، وكتابات المخزون العامة على مخزون الفان مرفوضة؛ كل تحميل إضافي له قيد مستقل بمفتاح إذن التحميل وسطور دائنة مجمعة بمصدر الصرف الفعلي، والمناقلة بين فانين ذرية بقفل الرحلتين ورفض المتصفية وقيد متوازن واحد بتكلفة اللقطة عبر الكاتب المحاسبي القانوني؛ محلل واحد لأسبقية دفعات الصيدلية/العامة في الجرد والتسويات وتحميل الفان مع استثناء مجمع ضيق موثق بالتدقيق؛ جرد بإشارة سالبة صريحة، نقل قسم جماعي واحد بمسار واحد، وحراس مواقع الصناديق (bins)؛ مضاعفات الوحدات من السيرفر فقط، وإفراج الحجر مسقوف بكمية مفرجة لكل سطر (هجرة 0363) فلا يُفرج عن نفس الكمية مرتين.
- **أدلة التحقق:** خمسة اختبارات حرجة مربوطة في القائمتين قبل اختبار الذيل: `van-pack3-ledger-pool.spec.ts`، `van-pack3-van-guards-transfers.spec.ts`، `van-pack3-batches.spec.ts`، `van-pack3-stocktake-category-bins.spec.ts`، `van-pack3-units-quarantine-migration.spec.ts` (PGlite بخدمات حقيقية)؛ نتائج تشغيل التكامل والبوابات الكاملة عند المنسق قبل الالتزام.
- **قيود:** لا نطاق فرع إضافي مضاف في هذه الحزمة فوق التحقق الحالي من المصدر؛ استثناء الدفعات المجمع (pooled) ضيق ومشروط بإيصالات مجمعة ورصيد فعلي وتدقيق؛ مسار نقطة البيع المجمع (POS pool) باقٍ كما هو مؤقتاً بالرصيد الفعلي فقط دون اختراع فرق.

### حزمة (4) شريحة أ: دورة حياة الحجز المسبق (Pre-Sales) (2026-12-18)
- **الحالة:** منفّذة في الكود على فرع `van-bundle-4`، غير ملتزمة بعد — بانتظار بوابات المالك قبل الالتزام والرفع، وهجرة 0364 لم تُطبق على الإنتاج.
- **السلوك المحمي:** تسعير الحجز من السيرفر فقط (سعر العميل المرسل يُتجاهل، النقدي بسعر التجزئة × المضاعف الموثّق ناقص عرض السيرفر، وخصم الرأس مرة واحدة)، رفض صريح لأي سطر بكمية صفر أو أقل، نطاق مخزن المندوب على الإنشاء، وإنشاء العميل الجديد داخل معاملة الطلب فلا يبقى عميل يتيم عند فشل الحجز؛ كتالوج المخزن بسعر التجزئة فقط لكل مستدعٍ (حذف التكلفة والجملة والآجل والمستهلك نهائياً لا إخفاءً مشروطاً)؛ الاعتماد والرفض انتقالات شرطية ذرية، والرفض قبل التحميل يحرر الحجز مرة واحدة ويصفّر حجز السطور؛ التجميع يخصص ولا يحوّل (`allocated_for_load` مرتبط بإذن تحميل لكل مخزن مصدر مع بقاء الحجز، شكل كمية موحد، ورفض المندوب غير النشط)، والتنفيذ يستهلك الحجز داخل معاملته وينقل الطلبات إلى `loaded`، ورفض/حذف/إلغاء الإذن يعيد الطلبات للمعتمد مع بقاء الحجز؛ التحويل لفاتورة بصافي السطور المجمد دون خصم مزدوج ودون خصم كاش نظامي ثانٍ مع بقاء سطور الصنف المكررة بأسعارها؛ التسليم عند الباب بنقطة نهاية للمندوب المعيّن على رحلة مفتوحة (فاتورة واحدة من مخزون الفان بالسعر المجمد، وسيلة الدفع الفعلية والمدفوع مسجلان، كميات مسلّمة ومرفوضة لكل سطر، والمرفوض يبقى على الفان دون تحرير حجز مخزن، والرفض الكلي بلا فاتورة وبلا حركة مخزون)؛ هجرة 0364 بأعمدة دورة الحياة وفرع المندوب الرئيسي وفحوص قبلية تسمي الصفوف المخالفة وترحيل خلفي للخانات الفارغة فقط دون إعادة كتابة حالات تاريخية.
- **أدلة التحقق:** اختباران حرجان مربوطان في القائمتين قبل اختبار الذيل: `van-pack4-presales-lifecycle.spec.ts` (6 حالات بخدمات حقيقية على PGlite: تسعير، كتالوج، انتقالات، تجميع وتنفيذ، تحويل، تسليم جزئي ورفض باب) و`van-pack4-presales-migration-0364.spec.ts` (هجرة 0364 ذهاباً وإياباً وترحيل خلفي وفحص يتيم)؛ نتائج بوابات التكامل الكاملة عند المنسق قبل الالتزام.
- **قيود:** ضريبة الفاتورة تُحل من إعدادات المستأجر كمسار التحويل القائم، فإجمالي الفاتورة قد يختلف عن إجمالي المسلّم عند تفعيل ضريبة؛ حقول سعر الآجل/المستهلك الاختيارية في أنواع الواجهة باقية لشريحة الواجهة، وحقل سعر الوحدة في طلب الإنشاء مقبول على السلك ومتجاهل توافقاً مع الواجهة الحالية.

### حزمة (4) شريحة ب: الصلاحيات ونطاق الفرع وفرع المندوب (2026-12-18)
- **الحالة:** منفّذة في الكود على فرع `van-bundle-4`، غير ملتزمة بعد — بانتظار بوابات المالك قبل الالتزام والرفع.
- **السلوك المحمي:** منح شروط الائتمان (عميل آجل/حد موجب/أيام ائتمان مقصوصة 0–365) وتغيير إسناد العميل لمندوب فعلان بصلاحية سيرفر صريحة في كل المسارات (إنشاء وتعديل العميل من المكتب، إنشاء السائق الميداني، البيع الميداني، حجز Pre-Sales) مع بقاء العميل النقدي حراً للكاشير وإعادة الحفظ بنفس القيم مروراً طبيعياً؛ المندوب المقيد يحتاج علم can_add_customers دون PIN لعميل جديد ويُختم هو مسنداً ومنشئاً مهما ادعى الطلب، وبيانات السائق الوصفية لا تتجاوز الإسناد أو المنشئ أو شروط الائتمان، ومطابقة هاتف موحدة داخل المستأجر على عميل مندوب آخر ترفض بدل الإسناد الصامت، والبيع برقم عميل لا يضيف إسناداً، والتعديل بلا بيانات وصفية لا يمحوها، وإسناد المشرف يتحقق من المندوبين داخل المستأجر. المتأخرات من قيود sale_credit معمّرة فوق أيام الائتمان ناقص التحصيلات والمرتجعات FIFO (شريحة الآجل المجزأ والجزئي مشمولة) بمساعد واحد لبوابة البيع وكشف الحساب، ومبلغ تجاوز الحد يظهر في فرعي الحظر والتأخير فلا يلغي PIN التأخير علم تجاوز الحد. الفرع NULL نطاق مركزي صريح بمسند واحد (مواقع/أرصدة/نظرة عامة/جرد وحركات/تحويلات/صناديق/تالف/قواعد إعادة طلب): المركزي يحتاج canManageBranchStock فوق فروع مسندة، وبلا فروع لا بيانات إطلاقاً، وتسوية بلا مخزن مفحوصة النطاق، ومنح الفروع جزئي من فروع المانح بلا منح ذاتي والافتراضي داخل الممنوح، والإعدادات لا تحوّل مخزن فان لعام أو العكس، وقواعد إعادة الطلب بصلاحيات قراءة/كتابة ونطاق فرع وتحقق مفاتيح داخل المستأجر مع مرور المجدول. حقول هوية المندوب (PIN/هاتف/صلاحيات/فرع رئيسي) عند التعديل تحتاج deliveryRepsAdmin وأعلام الخصم للإدارة فقط، والهاتف الغائب محفوظ والمكرر مرفوض بالاسم والمطابق لمستخدم دخول محذّر صراحة لأنه رابط الهوية المصمم، والتدقيق يسمي الحقول المعدلة. فرع المندوب الرئيسي يربط كل تحميل (فتح رحلة/إضافي/طلب إذن/مراجعة): المرتبط يحمّل من فرعه أو المركزي فقط، وغير المرتبط مقيد بنطاق المستخدم المنفذ وصلاحيته المركزية، والمخزن الافتراضي وقائمة مخازن السائق واعيان بالفرع، ونافذة المندوب تحمل حقل الفرع الرئيسي.
- **أدلة التحقق:** `van-pack4-permissions.spec.ts` مربوط في القائمتين قبل اختبار الذيل (خدمات حقيقية على PGlite: ائتمان وإسناد وحقن بيانات وصفية ومتأخرات FIFO ونطاق مركزي وهوية مندوب ومنح فروع وإعدادات وقواعد إعادة طلب ونطاق تحميل الفرع).
- **قيود:** الرصيد الافتتاحي ليس ديناً معمّراً في حساب المتأخرات (sale_credit فقط)؛ مندوب غير مرتبط بلا مستخدم منفذ قابل للحل (توكن سائق بلا دخول مرتبط) لا نطاق مستخدم يقيده فيمر التحميل كإقلاع أول؛ ضريبة البيع الميداني تضاف بعد بوابة الائتمان كما هي قائمة.

### Stage 2 بعد تقارير الفان V1 (2026-12-21)
- **الحالة:** منفّذة في نسخة VM على أساس `12c19911d`، غير ملتزمة وغير منشورة — بانتظار تقرير النتائج وموافقة محمود؛ لا هجرة جديدة (العدد ثابت 471).
- **السلوك:** مرتجع الفان المعتمد يدخل التقارير العامة بحصة ضريبة نسبية (إجمالي المرتجع × ضريبة الفاتورة ÷ إجمالي الفاتورة) فصافي قبل الضريبة يطابق V1 بالمليم؛ `clientTxId` إلزامي غير فارغ على البيع الميداني والتحصيل الميداني وتسوية الرحلة (400 بدونه، وإعادة الإرسال بنفس الرقم لا تكرر الترحيل، وواجهة المندوب تولّده ثابتاً للبيع والتحصيل وتحمله في جسم التسوية مع الهيدر)؛ ربط الرصيد غير المربوط بمخزن يكتب حركة مصدر سالبة مزدوجة عبر كاتب الحركات الموحد فلا انحراف في فحوص سلامة المخزون؛ مفاتيح أرشفة المنشأة مرفوضة من إعدادات المنشأة العادية ولا تُقرأ منها؛ فحص الأمان أسبوعي الأحد 03:00 UTC مع بقاء اليدوي.
- **أدلة التحقق:** `backend/test/critical/stage2-van-reports-followup.spec.ts` (PGlite بخدمات حقيقية + البايب الحقيقي: فاتورة خاضعة 1140 بضريبة 140 ومرتجع 228 فصافي قبل الضريبة 800 في التقريرين، رفض 400 بدون clientTxId في المسارات الثلاثة وتسوية واحدة عند إعادة الإرسال، حركتا stock_assign مزدوجتان وصفر انحراف في 4 فحوص مخزون، رفض مفاتيح الأرشفة، وكرون أسبوعي) مربوط في قائمتي critical قبل اختبار الذيل؛ بوابات التكامل الكاملة في تقرير النتائج قبل الالتزام.
- **قيود:** مرتجع الميدان والاستبدال التالف بقيا بـclientTxId اختياري في هذه الحزمة المغلقة؛ تسوية الأدمن باقية على هيدر منع التكرار والإنترسبتور كما هي؛ الخصومات التاريخية بلا حركة مصدر لا تُرحَّل خلفياً.

### 2026-12-23 — Van-critical P1: driver session, price-list floor
- Rep PIN is never stored on the device and there is no offline PIN login; owner decision 2026-12-23: the driver session is persisted on the rep device (localStorage) behind one helper, so closing the page and reopening it offline stays logged in with no PIN prompt, a legacy plaintext-PIN auth cache purges the whole legacy session on sight, permission refresh uses the driver-portal profile endpoint with the current token (no PIN replay, silent offline/401), driver tokens are issued for 24 hours (other portals unchanged), and both manual logout and a PIN change clear all driver-portal storage immediately (the rotated PIN-change token is not stored) while the un-synced offline money queue stays scope-keyed so un-posted sales/settlements are never silently lost. Evidence: `frontend/src/shared/api/delivery-reps.api.spec.ts`, `backend/test/critical/driver-token-invalidation-m14.spec.ts` (written, CI is the judge; nothing run locally).
- Van field sales enforce the POS below-floor gate and the price-list cap/floor judgment for lists of any creator (own/legacy/other); refusal is explicit with a supervisor-PIN code unless an approved supervisor override PIN is present. Rep combined 5% cap and no-price-edit unchanged. Evidence: `backend/test/critical/van-critical-p1-price-list-floor-rollup.spec.ts`.
- Van customer import (2026-12-23): a shop can be assigned to several reps from one sheet row, each with his own visit days (rep_schedules, same model as the customer screen); the rep route read honours a present per-rep schedule over the unified union and returns shop owner name + second mobile for the shop card. Unlinked rep names are reported in the import result instead of failing silently.
- Offline refresh (2026-12-23): the service worker precache is build-guarded (index.html, entry JS/CSS, VanSalesMobilePage chunk, minimum entry count) after a minimatch override forced across majors emptied the precache and no worker installed; minimatch overrides stay inside each consumer's declared major in frontend and backend, registration failures are reported to the frontend-error log, and the offline queue syncs on listener start and on return to visible in addition to the online event. The manifest shortcut and home-screen entry already point at /van-sales (start_url / redirects a persisted van session there); no platform-specific code. Evidence: `frontend/scripts/sw-precache-check.mjs` (qa:perf:dist), `frontend/tests/e2e/van-offline-refresh.spec.ts` (env-gated production-build Playwright, not run locally, never counted as passed).
- Van dedup distinguishing key (2026-12-23): a field sale or field collection carrying a `clientTxId` dedups only by (tenant_id, client_tx_id) — two identical baskets or two equal collections under distinct keys post as two operations even seconds apart or concurrently; the basket/amount fingerprint layers (in-flight map, recent cache, 4-second database twin/backstop) apply only to keyless submissions, and a same-key retry still replays the original. Evidence: `backend/test/critical/van-sale-dedup-key.spec.ts`, `backend/test/critical/rep-field-collection-dedup-keys-m8.spec.ts`, `backend/test/critical/van-sales-concurrency-dedup.spec.ts`, `backend/test/critical/van-rapid-fire-signature.spec.ts`, `backend/test/critical/field-collection-twin-scope.spec.ts` (written, CI is the judge; nothing run locally).
- Van settlement pending-approvals gate (2026-12-23): submitting a settlement and settling a trip refuse with 409 `TRIP_HAS_PENDING_APPROVALS` (Arabic message naming both counts) while a field return or damaged swap on the trip still awaits supervisor approval; the supervisor approves or rejects first, then settlement runs with the returned units inside the count/unload. Approving a return on an already-settled trip is unchanged. Evidence: `backend/test/critical/van-settle-pending-approvals-gate.spec.ts` (written, CI is the judge; nothing run locally).
- Dispatched load permit immutability (2026-12-23): reviewing, deleting, or driver-cancelling a permit that was dispatched after the screen read it now refuses instead of rewriting/deleting the dispatched permit; pre-sales allocations are released only after a delete/cancel actually succeeds. Evidence: `backend/test/critical/van-trip-locked-state-recheck.spec.ts` (written, CI is the judge; nothing run locally).
- **Settlement/swap/packaging guards (2026-12-23):** submit-settlement locks the trip and refuses a settled trip (409 TRIP_ALREADY_SETTLED, no write; re-submit while open+submitted_by_rep allowed); unload/night-stock decisions read post-count stock (found units in a book-empty van unload, or need night-stock approval to stay); stock shortage/overage rep-ledger rows gate on > 0 exactly like the journal legs (0.01@2dp, 0.005/0.010@3dp never journal-only); damaged-swap remaining subtracts already-returned pieces (field returns approved/pending + /returns sale documents, carton multiplier converted, rejected ignored, swap-then-return allowed); packaging movements replay by clientTxId first, then require the locked trip still open (new movement on settled trip: 400 INVALID_TRIP). Evidence: van-settle-double-settle, van-settle-count-overage, van-settle-book-digits-variance, van-pack2-returns-damaged-swap, prompt7-van-idempotency-reports specs (written, CI is the judge; nothing run locally).

### 2026-12-23 — Admin settlement offline-sync confirmation
- `AdminSettleTripModal` now shows an RTL warning with an unticked checkbox: the admin confirms the driver's device is online and all offline transactions have synced before settlement; confirming unticked is blocked with a clear message and no API call, and the tick resets on trip change / modal reopen. UI only, no backend change. Evidence: `frontend/src/features/delivery-reps/components/AdminSettleTripModal.offline-sync-confirm.spec.tsx` (written, CI is the judge; nothing run locally).

### 2026-12-23 — Van reports settle refresh
- A settled trip with zero cash variance (counted = expected, no shortage/overage row) now counts as a settled trip in the reports (status-driven, business-day scope unchanged), so it no longer reads «لا رحلة مسوّاة في الفترة». Admin settlement invalidates the reports overview/tab queries and those queries refetch on mount/window focus, clearing the open-trip badge without a manual refresh. Evidence: `backend/test/critical/van-reports-v1.spec.ts` case 11, `frontend/src/features/delivery-reps/pages/van-reports/VanReportsPage.settle-refresh.spec.tsx` (written, CI is the judge; nothing run locally).

### 2026-12-23 — Rep sees total customer debt before confirming
- Checkout, sale customer card/form, itinerary hub and pre-sales screens now show «مديونيته معك» and «إجمالي مديونية العميل» with available credit = max(0, limit − total), or «ائتمان غير محدود» when the explicit flag is on (limit 0 without it is no credit); the checkout over-limit warning and after-balance judge the total the server checks, never naming the other rep. Active-trip/itinerary payloads carry `totalCompanyBalance` + `creditUnlimited`; an old offline snapshot without the total reads «غير مؤكد», and offline sales/collections move the stored total with the rep share. Collection cap/receipt balances unchanged; server stays final authority. Evidence: `backend/test/critical/rep-scoped-customer-reads-h7.spec.ts`, `frontend/src/features/delivery-reps/components/VanSaleCheckoutModal.total-debt.spec.tsx` (written, CI is the judge; nothing run locally).

### 2026-12-23 — Admin settlement offline-sync confirmation
- `AdminSettleTripModal` now shows an RTL warning with an unticked checkbox: the admin confirms the driver's device is online and all offline transactions have synced before settlement; confirming unticked is blocked with a clear message and no API call, and the tick resets on trip change / modal reopen. UI only, no backend change. Evidence: `frontend/src/features/delivery-reps/components/AdminSettleTripModal.offline-sync-confirm.spec.tsx` (written, CI is the judge; nothing run locally).

### 2026-12-23 — Internal tx key never displayed in notes
- The offline idempotency key no longer appears in user-visible notes: field-sale and field-collection writers stopped appending the bracketed tx tag (client_tx_id column is the dedup authority), the damaged swap keeps storing it (no client_tx_id column on its table), and van screens rendering a note (rep day log, admin trips, damaged swaps, field returns, rep financial ledger) strip the tag at display time for legacy and swap rows. Stored values and dedup lookups unchanged. Evidence: `backend/test/critical/van-tx-tag-never-displayed.spec.ts`, `frontend/src/features/delivery-reps/utils/van-note-display.utils.spec.ts` (written, CI is the judge; nothing run locally).

### 2026-12-23 — Load screen unit order from the sheet
- The van load-requisition screen leads with each item's sale-default unit from its imported data (box for Emad's box-sale/carton-purchase items, carton when the sheet sells by carton, the single unit's own name for باليته/كرتونة-only items), the other unit follows with its factor, available/requested read as base total with breakdown (87 علبة (14 كرتونة + 3 علبة)), and no non-piece base is labelled piece. The available-products catalog now carries every unit's base/sale/purchase flags; stock, price and submit math unchanged. Evidence: `frontend/src/features/delivery-reps/components/load-requisition/loadUnitDisplay.spec.ts` (written, CI is the judge; helper assertions also run locally via node type-stripping, vitest not installed in the worktree).

### 2026-12-23 — Van receipt header is the tenant identity
- Sale, collection and settlement receipts (HTML thermal, iOS share PNG, native lines, ESC/POS bytes, WhatsApp share) now header with the tenant identity from settings — brand/store name, logo, address, phone, tax number behind the POS printShow flags — instead of the source warehouse name that printed as the title on the real XP-P323B receipt VAN-261223-0009; warehouse is a secondary line, customer code and vehicle plate print when present, total quantity carries its unit, dates are western digits without seconds. Logo prints on HTML + iOS PNG paths; ESC/POS text bytes and the native bridge renderer cannot draw it yet. Evidence: `frontend/src/features/delivery-reps/utils/van-sales-receipt.spec.ts`, `frontend/src/features/delivery-reps/utils/van-collection-receipt.spec.ts` (written, CI is the judge).
- Van sale receipt now honours the same general printing settings as the cashier receipt (2026-12-24, owner decision): document type/number, date, branch, cashier-as-rep, customer + delivery details with customer address, item count, pieces/total quantity, discount and payment breakdowns, barcode and invoice footer each follow their printShow toggle with POS defaults, on HTML thermal, iOS PNG lines, native lines, ESC/POS bytes and WhatsApp; collection/settlement take the identity/footer/transfer subset. Wallet/InstaPay transfer numbers print in the footer only when genuinely set — the schema placeholder never prints. Evidence: `frontend/src/features/delivery-reps/utils/van-sales-receipt.spec.ts` (written, CI is the judge).
- Van printing box inside the one printing-settings place (2026-12-24, owner decision): shown only for van tenants (delivery-reps/van module or wholesale/distribution activity), toggles for customer balance statement, transfer numbers, customer address, item count, rep vehicle and warehouse all default ON and hide from van printing only; the consumer-price toggle moved into the same box. Ticking transfer numbers opens InstaPay/wallet fields reusing the existing storage — the schema placeholder never prefills or prints. Van sale receipt compressed into paired rows (invoice+date, customer+rep, phone+vehicle, payment method+status, balance pairs, item count+total qty) across HTML, native/iOS lines, ESC/POS and WhatsApp; 58mm stacks an overflowing pair. Collection/settlement honour the same toggles. Evidence: `frontend/src/features/delivery-reps/utils/van-sales-receipt.spec.ts`, `frontend/src/features/settings/components/forms/tabs/PrintingSettingsTab.spec.tsx` (written, CI is the judge).

### 2026-12-23 — No supervisor PIN in van selling
- Van selling has no supervisor PIN anywhere (owner decision: the rep is alone in the street). Discount above the manager-set cap (default 5% combined) hard-blocks with current/cap percents and a reduce-the-discount message, even if an old client sends a PIN; card/bank/InstaPay/e-wallet proceed on the transfer reference alone; credit is allowed but an over-ceiling/blocked/overdue customer blocks the credit portion (contact company/collect first, cash still possible, manager raises the ceiling in settings); geofence far from a known customer location warns and logs the distance and proceeds, no known location means no warning; bonus outside an active BOGO entitlement blocks. Settlement, trip-expense, waiver and collection PINs unchanged. Evidence: `VanSaleCheckoutModal.spec.tsx`, `van-rep-discount-cap-tenant-setting.spec.ts`, `van-field-noncash-evidence.spec.ts`, `van-route-sale-gate.spec.ts`, `rep-permission-flags-h9.spec.ts`, `van-pack2-bogo-settled-lock.spec.ts` (written, CI is the judge).
### 2026-12-24 — No supervisor PIN in any van flow
- Field collection (card/bank/InstaPay/e-wallet) proceeds on the transfer reference alone; trip settlement never requires a PIN (legacy setting always reads false, admin toggle removed); trip expenses of every category/amount record on description + receipt photo; rep-ledger waiver at any amount is decided by the manager from his own logged-in account with mandatory reason and maker-checker unchanged. Discount above the cap still hard-blocks. Evidence: `van-field-noncash-evidence.spec.ts`, `van-rep-self-settle-no-pin.spec.ts`, `rep-waiver-approval-rule-m5.spec.ts`, `solo-admin-rep-waiver-override.spec.ts`, `van-trip-reconciliation-engine.spec.ts`, `van-pack2-bogo-settled-lock.spec.ts` (written, CI is the judge).
### 2026-12-24 — Transfer reference optional, cross-rep customer sale allowed with alert
- Card/bank/InstaPay/e-wallet van sales and field collections proceed with or without a transfer reference (owner decision: optional, never block the sale); a typed reference is stored as evidence, labels say optional. Selling to another rep's customer posts on field and POS rep paths with no PIN and records a manager-visible cross-rep-sale alert (assigned rep may be sick). Evidence: `van-field-noncash-evidence.spec.ts`, `van-route-sale-gate.spec.ts`, `van-trip-reconciliation-engine.spec.ts`, `VanSaleCheckoutModal.spec.tsx` (written, CI is the judge).
### 2026-12-24 — Chrome Web Bluetooth printer memory
- Chrome printing reuses the previously granted belt printer via getDevices() matched by saved id/name, no picker popup on later prints; picker only when none granted/unreachable or via «تغيير الطابعة», and the choice is saved. Evidence: `escpos-printer.spec.ts` (written, CI is the judge).

### 2026-12-24 — One-line receipt items
- Every van sale item prints as exactly one line/row (item | qty+unit | price | total) on HTML thermal, native/iOS lines and ESC/POS at 80/58mm; long names ellipsize inside their column, bonus/consumer markers inline, compact money, iOS PNG shrinks the row font instead of wrapping, separator/spacing waste tightened. Evidence: `native-printer.util.spec.ts`, `van-sales-receipt.spec.ts` (written, CI is the judge).

### 2026-12-24 — Web Bluetooth raster printing (Bluefy/Chrome)
- Web Bluetooth receipt is Canvas-rendered 1-bit GS v 0 raster (576 dots 80mm / 384 dots 58mm, 48-row bands paced 40ms, white margins trimmed, hard threshold <128, ESC @ start, ESC d 4 feed + cut), not raw UTF-8 text (Arabic broke on belt printers); 100-byte chunks (20 on failure) preferring writeValueWithResponse ACK pacing, WithoutResponse paced 20ms; acceptAllDevices primary with the full Neon service/write-characteristic UUID table (Xprinter/Rongta/Star/Bixolon/Sewoo/TSC/Zebra/Gprinter/Hoin/Goojprt/HM-10/Nordic UART) and dynamic discovery; session device singleton for Bluefy (no getDevices), 5s connect timeout with picker fallback, print mutex + per-write timeout. Web Bluetooth needs BLE ESC/POS printers — Bluetooth Classic-only printers and Zebra CPCL/ZPL are NOT supported on this path. Owner retests on Bluefy/iPhone — not yet device-proven. Evidence: `escpos-printer.spec.ts` (written, CI is the judge).
### 2026-12-24 — Smart discount: supervisor PIN-or-reduce (cap % + cost floor), receipt item shrink
- The supervisor PIN returns for ONE van-selling gate only (owner decision, supersedes the discount part of the 2026-12-23/24 no-PIN sections above; credit ceiling, bonus/BOGO, card/wallet reference, geofence, collection and settlement stay PIN-free): a rep discount above the tenant cap % (combined line + invoice, default 5%) OR pushing a line net below its frozen cost stops the sale with two options — enter the supervisor code (given by phone) or reduce the discount. Checkout modal shows the PIN field only while a gate is triggered; the server verifies once before the sale transaction (`verifySupervisorPin`, shared manager PIN or admin password, maker-checker), records the approver on the invoice note + audit when actually used, and never stores the PIN. Wrong/absent PIN keeps the same hard block with the two-options message; the cost-floor message never reveals cost/margin («عدى الحد المسموح للصنف ده»). A used approval also satisfies the selling-floor check for the discount it approved (deliberate below-cost clearance posts; a verified-but-unused PIN does not). Permission flags still bind (no discount channel, no discount — PIN or not). Offline: the PIN is never queued/stored — an offline above-limit sale is refused by the existing offline PIN guard, so offline the rep reduces the discount. Evidence: `backend/test/critical/van-rep-discount-cap-tenant-setting.spec.ts` (cases 3/5/10/13/14: cap PIN passes/wrong blocks, sugar 2%-margin 3% line+invoice discount blocked/PIN passes, 1% passes), `backend/test/critical/rep-permission-flags-h9.spec.ts` case 4, `frontend/src/features/delivery-reps/components/VanSaleCheckoutModal.spec.tsx` (written, CI is the judge; nothing run locally).
- Receipt item stays exactly one line; the item font now shrinks so the name fits as much as possible before truncation: HTML thermal item table base 9.5px -> 8.5px with the name stepping 8.5/8/7.5/7px by length, iOS/raster canvas noWrap rows shrink to a lowered 12px floor (was 16px); native/ESC-POS fixed-char lines keep truncation. Evidence: `frontend/src/features/delivery-reps/utils/van-sales-receipt.spec.ts`, `frontend/src/features/delivery-reps/utils/ios-thermal-share.util.spec.ts` (written, CI is the judge).
### 2026-12-24 — Non-cash transfers under accountant review
- Card/wallet/InstaPay/bank-transfer van field sales and field collections post immediately (never blocked, transfer reference still optional, customer balance drops at collection) but are stamped `transfer_review_status='pending_review'` (migration `2040000000383_van_transfer_under_review`, columns on `sales` + `customer_payments`): the amount does not close as confirmed collected in the rep's custody until an accountant matches it to the bank/wallet statement and confirms it in the admin queue (`GET /api/van-sales/admin/transfer-reviews`, `POST /api/van-sales/admin/transfer-reviews/:kind/:id/confirm`, permission `deliveryRepsAdmin` or `accounting`; confirm is tenant-scoped, idempotent, stamps reviewer + server time, refuses cash/credit/historical NULL rows). Cash and credit rows keep NULL; historical rows are not backfilled. Trip settlement is never blocked by pending amounts and its result now shows `pendingReviewTotal`/`confirmedReviewTotal` separately plus the `expectedBankTransfers` split (`expectedBankTransfersPending`/`expectedBankTransfersConfirmed`; card sales count in pending review but never entered the bank-transfer base, so they stay out of the split). No frontend queue screen yet — backend API only. Evidence: `backend/test/critical/van-field-noncash-evidence.spec.ts` case 15 (queue, confirm, idempotency, tenant scope, trip totals, settlement echo; run locally green), `api-versioning.spec.ts` re-pinned 1772 legacy routes.
### 2026-12-24 — Web Bluetooth fast send + interrupt abort (Bluefy resume corruption)
- Owner printed from iPhone/Bluefy, left the app mid-print, reopened and the printer resumed the remaining receipt with a garbled tail (iOS suspends the WebView mid-write). Neon verdict transport: 180-byte writeValueWithoutResponse chunks paced 15ms (unpaced bursts silently drop in iOS queue / UART bridge), last chunk of each 48-row band ACKed as flow-control valve, final feed/cut ACKed as completion barrier, per-WithResponse-write timeout 11s, white rows as plain zero raster rows (no ESC J compression), progress % in modal + «تم الإرسال» after final ACK. Print-resume/flush state machine reverted 2026-12-24 after owner regression photos (timeout, stuck 75%, garbled Chinese chars, duplicated header). Any write error, timeout, or document.hidden mid-print stops the loop immediately, disconnects GATT, blocks reconnect 500ms, never sends bytes after a timeout on the same connection; no auto reprint/resume/flush/ladder retry/timer-drift. Modal shows «انقطعت الطباعة — اضغط لإعادة الطباعة» and that button alone reprints from the start on a fresh connection, ESC @ + ESC d 3 first. Evidence: `escpos-printer.spec.ts` (fast chunk sizes, no-ESC-J raster, error/hidden stop + disconnect, 11s timeout + 500ms reconnect gate, slow-chunk no-drift, manual reprint prefix; written, CI is the judge).
- Van receipt theme (2026-12-24, owner finding): the boxed/classic/ultra-compact selector (posReceiptTheme) shows for van tenants even with POS off, and the van receipt honours it — ultra-compact tightest spacing/fonts without boxed borders or separator rules, boxed framed sections, classic plain default — on HTML thermal, native/iOS lines and ESC/POS bytes; owner compression in every theme incl. boxed (shop+phone paired smaller, meta 2-3 facts/small line, shortened labels, address one shrinking line, toggles respected, line-count pinned). Evidence: van-sales-receipt.spec.ts, native-printer.util.spec.ts, PrintingSettingsTab.spec.tsx (written, CI is the judge).
- Van receipt footer respects printing settings (2026-12-24, owner finding): footer text prints only when tenant set invoiceFooter with showFooter on — no hardcoded thanks line on any van path (HTML, native/iOS, ESC/POS, browser thermal, WhatsApp, new-invoice modal, driver delivery receipt). زد branding line stays mandatory but small; no website yet. Evidence: van-sales-receipt.spec.ts, native-printer.util.spec.ts (written, CI is the judge).
- Van receipt look parity with cashier receipt (2026-12-24): brand-row header, label/value meta rows, black boxed item header, savings banner, payment-breakdown section, larger barcode; ultra-compact keeps compressed pairs; balance/transfer/rep-vehicle stay van-only.
- Van receipt identity/settings reach the rep device (2026-12-24): active-trip response carries whitelisted receiptSettings (shop name/logo/phone/address/tax, print toggles + theme incl. ultra-compact, van toggles, footer, transfer numbers, paper width) with and without an active trip; device caches them in the settings query cache and localStorage under the driver tenant scope, so live and offline-reload receipts print the real shop identity instead of the generic field-sales title/classic defaults. No other settings key is sent to the rep.
- Van checkout fits narrow handheld screens (2026-12-24, owner photos): debt/credit figures in wrapping grid, payment buttons wrap labels, parcels/photo/signature row wraps, compact padding, sticky confirm footer always visible.
- Van receipt modal compact on narrow handhelds (2026-12-24, Sunmi V2 Pro photos): one-line success header, printer setup collapsed behind «إعدادات الطابعة» (default closed, remembered), paired meta grid, one-row WhatsApp, sticky print footer.
- Receipt separator rules fit printable width (36 chars 80mm / 24 chars 58mm, never wrap) and item qty always prints with its unit (INV-VAN-RECEIPT-SEPARATOR-FITS-WIDTH).
- Invoice history refetches on every tab entry and a failed fetch shows retry, never a fake empty history (INV-VAN-SALES-HISTORY-REFETCH-ON-ENTRY).
- History-card actions sit on one row; reprint is «إعادة طباعة بلوتوث» opening the receipt modal, and the thermal print preview carries a screen-only back bar plus a history entry so Android back returns to the app (INV-VAN-HISTORY-REPRINT-BLUETOOTH, 2026-12-24).
- Van receipt modal hides «طباعة حرارية» on rep phones (Android/iPhone/APK); Bluetooth + WhatsApp + close only, thermal kept on clear desktop cashier screens (INV-VAN-RECEIPT-NO-THERMAL-ON-REP-PHONE, 2026-12-24).
- Van about brand line + rep-screen formatting (2026-12-24, owner): «منظومة زد لإدارة التوزيع والجملة» small line at the bottom of the اليومية tab and on the rep login screen opens an about sheet (field sales, route/GPS visits, collections, balances/credit, daily settlement, offline, Bluetooth printing); no program contact exists yet so none is shown or invented, header build hash unchanged. Route-card/hub invoice amounts and sale/collection messages render 2 decimals (660.00 not 660.000), settlement formula is one small nowrap line with exact legs, rep-screen dates/times use western digits (1:45 ص). Evidence: `VanAboutBrandLine.spec.tsx`, `VanSalesHistoryTab.spec.tsx` (run locally green).
- Rep device guards (2026-12-24): settlement voucher prints Bluetooth only, no transfer numbers on internal docs, Android back + swipe-right stay in-app (modal → previous tab → minimize), keyboard only after double-tap on a write field, no text-selection/callout bar on rep screens except inputs. INV-VAN-REP-DEVICE-GUARDS.
- Print wake lock (2026-12-24, owner): Web Bluetooth send holds a best-effort screen wake lock until the final ACK (re-acquired on visibility return, released after, unsupported never blocks) and progress reads «جاري الإرسال للطابعة N% — ما تخرجش من المتصفح لحد ما يخلص» so long receipts survive fast screen sleep. INV-VAN-WEB-BLUETOOTH-FAST-SEND-INTERRUPT-ABORT.
- Van APK download banner + stable link (2026-12-24, owner): Android-browser visitors on /van-sales (login + rep dashboard) get a dismissible «نزل تطبيق المندوب» banner to https://app.zsystemai.com/downloads/zsystems-van-rep.apk; never inside the APK, iOS, or desktop; dismissal remembered. Each APK build publishes to the persistent server downloads dir and every deploy restores it into the fresh dist, so the link always serves the latest build; the same link is a «تطبيق مناديب الفان (Android)» card on the public /download page beside the bridge. INV-VAN-APK-DOWNLOAD-BANNER.
- Van APK publish gate (2027-01-01, owner order): publishing to the stable link is gated like the server deploy — ci-full + Documentation integrity must succeed in the same run on the exact SHA, only a release build signed with the VAN_REP_* keystore secrets may publish (missing secrets fail loudly by name; manual debug builds are test artifacts only), emergency bypass is publish_directly + recorded reason on main with signing never bypassed, and versionCode is 1000 + run number so updates are monotonic. Limitation at introduction: the four signing secrets were not yet configured in GitHub, so live publishing stays fail-closed (previous APK and installed apps unaffected) until the owner supplies the release keystore secrets; the first signed release will require a one-time uninstall/reinstall on phones running the old debug-signed APK after their offline queue is synced. INV-VAN-APK-PUBLISH-GATE.

### 2026-12-24 — iPhone print speed + header garble fix
- Owner iPhone/Bluefy print completed but very slow, header (logo/shop name/phone) garbled Chinese, rest clean from warehouse line. Census: header ~269 raster rows (logo block 128px + large name + phone), receipt ~100KB = ~1000 ACK round trips at 100-byte iOS chunks. Fix: iOS chunk 180-byte WithResponse (Neon trial step; long-write splits safely, unlike WithoutResponse), sacrificial full-band zero preamble before ESC @ closing any GS v 0 band left pending by an interrupted job (NULs ignored in text mode), canvas logo block 128->72px at 80mm, line-height ratio 1.5->1.3, vertical padding 20->10px. Estimated ~75KB / ~420 ACK chunks vs ~100KB / ~1000. Device retest owed (power-cycle printer first per Neon). Evidence: `escpos-printer.spec.ts` + `ios-thermal-share.util.spec.ts`.
- Van receipt on POS template (2026-12-24, owner): van sale HTML receipt renders through the cashier buildReceiptDocument template (same header/meta/items/totals/theme/toggles, paired meta, van extras balance/transfer/rep/vehicle as template hooks); native raster + ESC/POS share one section-lines model with the same order/labels/toggles. INV-VAN-RECEIPT-POS-TEMPLATE.
- Checkout delivery-confirmation card (2026-12-24, owner): parcels/photo/receiver ID-signature inside one closed-by-default «تأكيد الاستلام» collapsible line in van checkout, expands on tap, filled summary on header; notes/WhatsApp stay outside. INV-VAN-CHECKOUT-DELIVERY-CONFIRMATION-CARD.
- Admin review tabs (2026-12-24): transfer-review accountant queue + customer GPS location view/reset screens in van admin console, existing APIs. INV-VAN-ADMIN-REVIEW-TABS.

- Load-requisition availability refusal names the product, and cart lines never carry a source warehouse with zero available (source and available always same warehouse). Evidence: `backend/test/critical/van-pack3-ledger-pool.spec.ts`, `frontend/src/features/delivery-reps/components/load-requisition/useRequisitionCart.spec.tsx`.
- Van settings cards reachable for van tenants (2026-12-24): blind settlement, rep discount cap and cash discount moved out of the POS-settings block into their own van settings section in the sales/inventory tab — all three show only with van signals (van/delivery-reps module or wholesale/distribution activity), cash discount included; blind mode and cash discount percent now travel in the settings save payload explicitly instead of being silently dropped. Wallet/InstaPay transfer fields are no longer seeded with a placeholder number/provider: unset stays empty in the form, the payload and the server save (old-client placeholder stripped), print fallback is generic «محفظة إلكترونية». Evidence: `SalesInventorySettingsTab.van-settings.spec.tsx`, `frontend/src/features/settings/contracts.spec.ts`, `backend/test/critical/transfer-placeholder-never-seeded.spec.ts`.
- **Van receipt live settings sync, uniform clarity & unclipped handheld modals (`INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS`, 2026-12-24):**
  - Added dedicated ultra-fast `GET /api/driver-portal/van-sales/receipt-settings` (`Cache-Control: private, no-cache, no-store, must-revalidate`, `VanSalesController.getReceiptSettings` → `VanSalesService.getReceiptSettings` → `loadVanReceiptSettings`) and `refreshVanReceiptSettingsLive` wired on mount + BEFORE EVERY print tap in `VanSalesReceiptModal`, `VanCollectionReceiptModal`, and `VanSettlementReceiptModal` (no permanent `settingsRefreshedRef` lock, and `offline-snapshot` cache reads never overwrite fresher live settings).
  - Updated `model-thermal-canvas.ts`, `template-document.ts`, `template-header.ts`, `template-items.ts`, `model-lines.ts`, and `van-sales-receipt.utils.ts`: ONE uniform crisp bold font size (`18px/700` on 80mm, `15px/700` on 58mm; `9.5px` HTML) with clean 2-line wrapping for long item names (zero shrinking to `13px`/`7px`), breathable meta rows, full-width customer address without the «عنوان العميل:» label (keeping «العميل:» and «هاتف العميل:»), unified English numerals (`0-9`) across all van receipts, non-colliding Totals borders, and trimmed vertical margins.
  - Root handheld modal fix in `StandardDialog.tsx` (`standard-dialog-shell-frame`) + `global-dialog-shell.css` (pinned flex-column header/footer, scrollable `min-height: 0` body, `100dvh !important` max-height on `<= 640px` without the colliding `48px` top gap), plus bottom safe-area polish on `VanSalesMobilePage.tsx` / `VanMobileNav.tsx`. Compacted `SalePickerDialog`, `VanSaleCheckoutModal` + `van-sale-checkout/*` (nowrap amounts/currency, short single-line Wallet card & financial separation notice, notes collapsed inside «تأكيد الاستلام»), `VanSalesReceiptModal` + `VanReceiptWhatsAppCard` (centered screen print-progress overlay + concise «جاري الطباعة...» button), `VanCollectionReceiptModal`, and `VanSettlementReceiptModal`.
  - Evidence (2026-12-24): 12 frontend test files green (`model-thermal-canvas.spec.ts`, `template.spec.ts`, `van-sales-receipt.spec.ts`, `native-printer.util.spec.ts`, `escpos-printer.spec.ts`, `ios-thermal-share.util.spec.ts`, `van-receipt-settings-cache.spec.ts`, `__tests__/VanSalesReceiptModal.spec.tsx`, `VanSaleCheckoutModal.spec.tsx`, `VanCheckoutOperationalCard.spec.tsx`, `StandardDialog.handheld.spec.tsx`, `printer-error.util.spec.ts`) + backend `van-active-trip-rep-data-hygiene.spec.ts`, `architecture-guard.spec.ts`, `module-boundary.spec.ts`, `project-maps.spec.ts`, `api-versioning.spec.ts`.

- Rep numeric pad + no select bar (2026-12-24): money/qty/phone fields inputMode decimal/numeric/tel, text/search full keyboard, arming double-tap collapses selection and blocks selectstart in-window, touch-callout none on rep inputs. INV-VAN-REP-NUMERIC-PAD-NO-SELECT-BAR.
- Settlement (اليومية) screen uniform compact scale (2026-12-24): one type scale across ledger/cash-counting/stock-audit/submit, amounts one line, tidy per-day and count rows (INV-VAN-SETTLE-UNIFORM-SCALE).
- **Van receipt 2×2 compact header, Rocket Print speed pipeline & 7-point offline hardening (`INV-VAN-ROCKET-PRINT-AND-OFFLINE-HARDENING`, 2026-12-24):**
  - Compacted van receipt meta header to strict 2-per-row half-width pairs (`16px` bold on 80mm / `13px` on 58mm): `نوع المستند ⟷ رقم الفاتورة`, `التاريخ ⟷ المندوب`, `العميل (بدون كود) ⟷ رقم الهاتف مباشرة`, `العنوان (نصف سطر) ⟷ حالة الدفع` (`template-document.ts`, `van-sales-receipt.utils.ts`, `model-thermal-canvas.ts`).
  - Rocket Print speed pipeline: `GS v 0 m=2` double-height raster (203 DPI horizontal sharpness × OR-merged 2:1 vertical rows = ~50% fewer bytes, with optional `high` m=0 toggle in printer settings) + 20-byte native `GS k 73` Code128 barcode; Android Classic SPP additionally omits the Bluefy-only 3.5KB zero preamble and uses `ESC J` white-row compression while Web Bluetooth/Bluefy preserves Neon preamble/WithResponse safety; `VanPrinterBridge.java` upgraded to `SPP_CHUNK = 4096` with single flush, remembered `lastWinningSppStrategy`, and `onCharacteristicWrite` callback-driven BLE; print-tap live settings wait capped at `350ms` (`0ms` offline).
  - Offline hardening: `pwa-offline-shell.ts` fixed with `{ ignoreSearch: true }` + `app-shell-fallback-v1` warmup & `vite.config.ts` `NetworkFirst` rule for `/van-sales`; `van-sales-offline.db.ts` + `van-offline-snapshot.helper.ts` clear Ghost Stock, overlay pending outbox deltas on snapshot save, and clear closed trip snapshots via `clearClosedTripSnapshot`; `VanSalesHistoryTab.tsx` + `van-offline-history.helper.ts` display & reprint queued offline sales offline; `GET /api/driver-portal/profile` performs sliding 24h token renewal (`DeliveryRepsDriverAuthService.refreshDriverToken`) and `useVanTrip.tsx` warns with pending-count reassurance on `401`; `logo-cache.ts` persists logo Data URIs in `localStorage`.
  - Evidence (2026-12-24): `model-thermal-canvas.spec.ts`, `escpos-printer.spec.ts`, `pwa-offline-shell.spec.ts`, `van-offline-hardening.spec.ts`, `van-sales-receipt.spec.ts`, `VanSalesHistoryTab.spec.tsx`, `__tests__/VanSalesReceiptModal.spec.tsx`, `architecture-guard.spec.ts`, `module-boundary.spec.ts`, `project-maps.spec.ts`, `qa:perf`, `file-size-check.mjs`, `import-layer-check.mjs`.
- Customer-card debt badge sign (2026-12-24): route/sale/pre-sales customer cards show debt without label — owing red -350, settled green 0, in-credit blue +50, nowrap currency (INV-VAN-CUSTOMER-DEBT-BADGE-SIGN).
- Van clock tenant-timezone + device-skew check (2026-12-25, owner: rep phone 2h behind, trip opened 09:00 showed 07:00): login/active-trip/trip-open responses carry serverTime + tenant timezone; frontend `van-clock.ts` persists {timezone, server−device offset} in localStorage, all van displays (admin trips/visits, delivery card, receipt datetime, statement issue date) render in the tenant zone never the device zone, and offline sale/collection stamps use correctedNow() (device + last offset). Skew beyond 5 minutes at login/trip-open warns the rep in Arabic (ضبط ساعة التليفون) and records a radar DATE_CHANGE_ATTEMPT with wasBlocked=false (skew + context in metadata) — never a refusal. Supervisor trip detail shows وصلت السيرفر (sales.received_at) beside offline invoice times. Supervisor trip detail expands an OPEN trip with its store visits (tenant-zone times, real duration with seconds, explicit GPS reason + coordinates); visits history returns captured rep GPS + gpsReason (shop still learning vs no phone GPS), check-in reads shop coords from gps columns + metadata, direct-sale duration is unknown (never fabricated 60s/1min, excluded from average), history pages at 500 with totalCount/truncated + limit to 1000 and the tab opens on the company day with كل الأيام. Cross-rep debt privacy: rep payloads/screens show own share + server-derived availableCredit only (no total, no other rep's share), rep field statement scoped to own share/sales/collections, collection from another rep's share blocked + radar alert with no amount named, cross-rep sale still posts + alert, owner/supervisor sees all in the routes-KPI debt section (customers expand to reps+amounts+last sale/collection; reps expand to customer grid cards+amounts). Targets card only on اليومية page, collapsed, one-line header with MM-YYYY + التفاصيل. Evidence: `frontend/src/features/delivery-reps/utils/van-clock.spec.ts`, `backend/test/critical/van-clock-skew.spec.ts`, `backend/test/critical/rep-scoped-customer-reads-h7.spec.ts`, `backend/test/critical/rep-target-engine.spec.ts`, `frontend/src/features/delivery-reps/components/VanSaleCheckoutModal.total-debt.spec.tsx`. INV-VAN-CLOCK-TENANT-TZ-SKEW.
- **Van thermal print clarity lock, Bluefy GATT cache speedup & offline advance-credit preservation (`INV-VAN-PRINT-CLARITY-AND-OFFLINE-CREDIT`, 2026-12-25):**
  - Locked crisp 203×203 DPI `GS v 0 m=0` (`'high'`) across all van Bluetooth printing (`resolveBluetoothRasterMode()` always returns `'high'` to auto-heal devices, and the degraded `m=2` «فائق السرعة» toggle is removed from `VanSalesReceiptModal.tsx`) while preserving every zero-quality-loss speed win (2×2 compact meta, 20-byte native `GS k 73` Code128 barcode, `0ms`/`350ms` settings sync, Android Classic zero-preamble + `ESC J` white-row compression, 4KB SPP bridge).
  - Added live GATT `writeChar` caching on `webBluetoothSessionDevice` (skips `gatt.connect()` and sequential `getPrimaryServices()`/`getCharacteristics()` on repeat prints while `gatt.connected === true`, saving ~1.2–2.0s on Bluefy; invalidated immediately on `gattserverdisconnected`, error, or `forcePicker`) plus known-printer-service priority short-circuit on cold connect (`escpos-printer.util.ts`).
  - Polished thermal receipt clarity & compactness in `model-thermal-canvas.ts` and `van-sales-receipt.utils.ts`: clean `600` weight on details/meta/items/balance/transfer lines (`800` only for brand title & grand total), `+4px` breathing gap between store title and phone, removed redundant double top border on the first Totals row, omitted redundant «تفقيط الطرود» box when `cartonsCount === 0` while item/piece count is already shown, widened boxed meta `rowGap` to `8px`, enforced even line heights, and `2px` card borders / `1.5px` dashed dividers.
  - Removed `Math.max(0, ...)` zero-clamping on `cust.balance` and `cust.totalCompanyBalance` in `van-offline-snapshot.helper.ts` so advance-payment negative credit («له») stays visible offline across snapshot refreshes/reconnects (matching `van-sales-offline.db.ts`).
  - Evidence (2026-12-25): `model-thermal-canvas.spec.ts`, `escpos-printer.spec.ts`, `van-offline-hardening.spec.ts`, `van-sales-receipt.spec.ts`, `native-printer.util.spec.ts`, `__tests__/VanSalesReceiptModal.spec.tsx`, ESLint (`0 errors`), `architecture-guard.spec.ts`, `project-maps.spec.ts`, `file-size-check.mjs`, `import-layer-check.mjs`.
- **Smooth continuous Android Classic SPP & safe iPhone Bluefy speedups (`INV-VAN-SMOOTH-SPP-AND-BLUEFY-SPEED`, 2026-12-25):**
  - Android Classic SPP (`native-printer.util.ts` + `escpos-printer.util.ts` + `VanPrinterBridge.java`): replaced 48-row micro-banding with continuous firmware-safe 255-row `GS v 0` bands (`RASTER_CONTINUOUS_BAND_ROWS = 255`, `yH = 0` safe for 25–30+ item receipts), omitted Bluefy preamble and mid-receipt `ESC J` motor splits, verified `SPP_CHUNK = 4096` with zero sleep and single trailing `sppOut.flush()`, upgraded `renderRaster` `rowsPerChunk = 255`, bumped Android `versionCode` to `3` (`build.gradle`), and added `push` path trigger (`frontend/android/**`) to `.github/workflows/build-van-rep-apk.yml` so new APKs auto-build and publish to `https://app.zsystemai.com/downloads/zsystems-van-rep.apk`.
  - iPhone Bluefy (`escpos-printer.util.ts`, `VanSalesReceiptModal.tsx`, `VanSettlementReceiptModal.tsx`): preserved crisp 203×203 DPI `m=0` and `180B` `WithResponse` safety while enabling `ESC J` whitespace skipping (`>= 6` blank rows), `255`-row continuous `GS v 0` bands on iOS (Android Chrome hybrid keeps `48`-row flow-control valve), and smart preamble gating (`shouldIncludeWebBluetoothPreamble`: full 3.5KB zeros on cold connect/error/disconnect/manual reprint/printer switch; lightweight `ESC @` on consecutive clean live prints).
  - Evidence (2026-12-25): `tsc -b`, ESLint (`0 errors`), `escpos-printer.spec.ts`, `native-printer.util.spec.ts`, `VanSalesReceiptModal.spec.tsx`, `van-offline-hardening.spec.ts`, `model-thermal-canvas.spec.ts`, `van-sales-receipt.spec.ts`, `file-size-check.mjs`, `import-layer-check.mjs`, `architecture-guard.spec.ts`, `project-maps.spec.ts`.
- **Field sale refused with «قيمة غير صحيحة في أحد الحقول» (`INV-VAN-NUMERIC-ACCOUNT-SCOPE`, `INV-DB-ERROR-NAMES-FIELD`, 2026-12-25):**
  - The GPS trail and store-visit rows written inside the sale transaction received the text account id in an INTEGER column, so the whole sale rolled back; check-in, live breadcrumbs, surveys and customer-location capture had the same defect. All writers now use `toNumericTenantScope`.
  - A new customer without a phone (field sale, pre-sales order) or without an address (pre-sales order) is stored with an empty text instead of NULL, which the schema refuses.
  - Delivering a pre-sales order by a rep with no linked user login records `created_by` NULL instead of 0.
  - A refused value now names its field in the message shown to the rep.
  - Evidence: `van-sale-real-schema.spec.ts` (all tenders, customer kinds, GPS on/off, offline, pre-sales, POS on the migrated schema), `error.mapper.spec.ts`, `api-error-message.spec.ts`.

### Van numbers and branch scope (2026-12-25)

- Van reports approved returns include return documents of posted `van_sale` invoices, by return date and allocated tax, split cash/credit from `refund_allocations`; trip cash custody is not reduced a second time.
- Van reports filters, overview, tabs, export, custody and exceptions follow the report branch scope (users without an assigned branch are unchanged).
- Fraud radar: a repeated-shortage event no longer adds to the amount at risk; blocked attempts count only events actually blocked.
- Rep monthly figures have one definition (`rep-month-figures.helper.ts`): net sales after both return kinds, collections = trip-linked `customer_payments` of the rep on every channel; tenant-timezone month and day bounds.
- Office sale returns and receipts linked to a trip now stamp `customer_ledger.van_trip_id`; older rows resolve their rep at read time.

- **Android GPS warm-up and honest GPS reason (2026-12-25, owner Android 7 APK test):** the WebView reads the system location service directly, so a cold satellite lock had only 8 seconds and every failure read «GPS مقفولة». While a trip is open and the app is visible, Android keeps one high-accuracy watch (`van-gps-warmup.ts`) and a visit start accepts a fix up to 2 minutes old; otherwise it waits up to 30 seconds. The dialog heading names a refused permission, a late signal or an unavailable location. iOS keeps its flow without the watch. Evidence: `van-gps-warmup.spec.ts`, `van-gps-cache.spec.ts`, `VanGpsMandatoryModal.spec.tsx`.
- **Deploy-window write resilience (2026-12-25):** a server deploy no longer loses rep work — writes refused by the deploy write-block (503 maintenance, never reached the backend) retry automatically in the shared http client for up to 180s, reads retry gateway errors briefly, and a van sale/collection that still cannot land queues in the offline outbox under the same clientTxId (deduplicated on sync) instead of failing visibly and being lost; the van sync engine pauses on maintenance without burning attempts or quarantining. The POS cashier is never held in the retry and still queues instantly. Evidence: `http.spec.ts`, `van-queueable-error.spec.ts`, `useVanSaleCollection.stable-client-tx.spec.tsx`, `van-sync.engine.spec.ts` (fail-first proven against the pre-fix sources).
- **Per-item bonus toggle + aligned discount column (2026-12-25):** the admin enables bonus per item from the product create/edit form (`products.bonus_enabled`, default off); the rep cart shows +بونص only on enabled items that also have an active BOGO entitlement, auto-insert skips non-enabled items with a named message, and the server refuses a manual bonus on a non-enabled item (`BONUS_NOT_ENABLED_FOR_ITEM`). Per-line discount boxes align in one fixed-width column across cart rows. Evidence: `sale-products.spec.tsx`, `van-pack2-bogo-settled-lock.spec.ts`.
- **Day cash total (2026-12-25):** supervisor day total = POS-shift opening cash + POS cash + van cash from today's dated cash events (cash/split sales and cash collections minus approved/ordinary cash refunds), regardless of when the still-open trip opened; cumulative trip counters are never used for today. Evidence: `van-trips-open-cash-kpi.spec.ts` case 7 (RED van cash 0 for a yesterday-open trip, GREEN after).

- **Dispatched permit item return (2026-12-26):** from the supervisor load-permits preview, each dispatched line has an «إرجاع للمخزن» button (quantity + supervisor password only). The posted permit is never edited; a linked reversal document returns the stock to the source warehouse with paired movements, a balanced unload journal, reduced trip loaded_amount and an audit row. Sold quantities and quantities past the permit remainder refuse. Evidence: `backend/test/critical/van-load-reversal-document.spec.ts`. INV-VAN-LOAD-REVERSAL-DOCUMENT.
- **Payment reversal + reversals page (2026-12-26):** a duplicate/wrong field collection reverses from the supervisor «العمليات العكسية» tab with supervisor password + mandatory reason — original payment never deleted, customer debt restored, trip counter reduced, mirror journal + audit row, double reversal and settled-trip reversal refused. The same tab lists cancelled invoices, approved returns and reversed collections (date/time, rep, customer, actor, reason) with type/date/rep/customer/actor filters. Invoice cancel reason is mandatory server-side; field-return reason is optional; collection amount starts at zero, never the full debt. Evidence: `backend/test/critical/van-payment-reversal-audit.spec.ts`. INV-VAN-PAYMENT-REVERSAL-AUDIT.
- **Duplicate collection warning (2026-12-27):** a second field collection for the same customer, same amount and same channel on the same tenant day stops with a confirm dialog naming the first receipt and its time — confirm records a real second payment, decline records nothing; reversed originals and offline sync replay do not warn. Evidence: `backend/test/critical/van-duplicate-collection-warning.spec.ts`. INV-VAN-DUPLICATE-COLLECTION-WARNING.
### 2026-12-26 — تغيير السعر أثناء الرحلة والبيع أوفلاين بالسعر القديم
- السعر الجديد يسري فورًا على الرحلة المفتوحة، ويصل للهاتف المتصل مع التحديث الدوري مع تنبيه «تم تحديث الأسعار» (فقط عند تغيّر سعر أو عرض أو قاعدة قائمة، لا عند حركة المخزون)، والسلة المفتوحة تُعاد تسعيرها.
- السيرفر يوقّع الأسعار التي يسلّمها مع الرحلة المفتوحة (HMAC مربوط بالمنشأة والمندوب والرحلة)، والهاتف يعيدها مع الفاتورة (`priceProof`) خارج بصمة مفتاح منع التكرار. بدون ترحيل قاعدة بيانات أو نقطة نهاية جديدة.
- فاتورة أوفلاين بسعر يطابق السعر الموقّع السابق تُقبل بالمبلغ المحصّل، دون حدث تلاعب، مع تنبيه إداري «بيع أوفلاين بسعر قديم قبل التحديث» (يذكر البيع تحت التكلفة الحالية إن وجد). سعر لا يطابق الحالي ولا الموقّع يُرفض مع `VAN_SUSPICION_PRICE_MANIPULATION` كالسابق.
- بيع متصل بالسعر القديم لحظة التغيير: 409 `VAN_PRICES_UPDATED`، والهاتف يعيد تحميل الرحلة ولا يحفظ الفاتورة أوفلاين.
- حكم قائمة الأسعار على السعر القديم هو السقف فقط، ولا يُطبّق على السطر المقبول حد التكلفة الحالية ولا حد البيع الأدنى الحالي (صلاحية الخصم وسقفه تظل ملزمة)، ويُذكر في التنبيه إن نزل صافيه النهائي تحت أيٍّ منهما؛ سطور السعر الحالي في الفاتورة نفسها تحتفظ بكل الحدود.
- **حدود:** تغيير نوع العميل أو تعيين قائمته أثناء انقطاع الهاتف غير مغطى؛ وهاتف معبوث به يعيد إرسال سعر أقدم حقيقي من نفس الرحلة المفتوحة يُقبل لكنه يترك تنبيهًا دائمًا.
- الأدلة: `backend/test/fixtures/van-old-price-cases.ts` (ضمن `van-price-list-wiring.spec.ts`)، `frontend/src/features/delivery-reps/__tests__/van-price-proof.spec.ts`.
- **Late discount adjustment (2026-12-26):** a discount the rep agreed but could not apply at sale time (cap blocked it, invoice issued full price, less cash collected) is granted after the sale from the supervisor «العمليات العكسية» tab («فواتير رحلات مفتوحة — خصم لاحق», amount + supervisor password + mandatory reason) as its own linked document (`van_late_discounts`, migration 0390) — the posted invoice is never edited. Journal Dr sales discount 4300 against rep custody (cash part, trip `cash_collected` drops so expected cash matches what was collected) / customer receivable + subledger (credit part, `credit_sales` drops) / amount owed back to the customer (electronic part); `sales_amount` drops by the whole amount. Cumulative grants never exceed the invoice total, an approved field return or a settled/submitted trip refuses (accounting settlement / shortage waiver instead), and a clientTxId retry returns the first document. Granted discounts list on the reversals page with actor + reason. Evidence: `backend/test/critical/van-late-discount-adjustment.spec.ts`, `VanReversalsAdminTab.spec.tsx`. INV-VAN-LATE-DISCOUNT-ADJUSTMENT.
- **Reversals filters rep dropdown + customer autocomplete (2026-12-27):** the audit-log rep filter is a dropdown of registered van reps (name + plate), never free text; the customer filter suggests matching customers (name + code) from the supervisor customer list as the supervisor types. Evidence: `VanReversalsAdminTab.spec.tsx`. INV-REVERSALS-REP-DROPDOWN-CUSTOMER-AUTOCOMPLETE.
- **Vehicle plate rename sync (2026-12-27):** renaming a fleet vehicle plate (`updateFleetVehicle`) follows every copy of the old plate in one transaction — assigned/shift reps and any rep carrying the old plate as text, van warehouse names, and customer route text (standalone token, shared routes keep the other plate) — via `van-fleet-plate-sync.helper.ts`; renaming onto a registered plate is refused. Re-saving a vehicle whose warehouse name still carries the pre-fix old plate heals the stale rep/route copies. Evidence: `backend/test/critical/van-fleet-status-derived.spec.ts` cases 21-23. INV-VAN-VEHICLE-PLATE-SYNC.
- **Rep home is the route list (2026-12-27):** refreshing/fresh-mounting the rep portal with an open trip lands on خط السير, never فاتورة بيع (no trip: cockpit start screen). Tapping خط السير (top or bottom nav) inside a customer hub returns to the full route list with search/filters reset. Evidence: `VanSalesMobilePage.spec.tsx`. INV-VAN-REFRESH-LANDS-ROUTE.
- **Customer sale opens vehicle goods (2026-12-27):** choosing a customer for a new empty-cart sale opens the vehicle-goods list directly, titled «فاتورة بيع لـ <customer>» (picker and sale header); returning with items in the cart never forces it open. Evidence: `VanSaleTab.spec.tsx`. INV-VAN-CUSTOMER-SALE-OPENS-VEHICLE-GOODS.
- **Hub sale opens the goods (2026-12-27):** فاتورة بيع جديدة / مرتجع / تحصيل from inside a customer hub hand off once to the page handler, which starts the visit (GPS) and then opens the vehicle-goods list titled «فاتورة بيع لـ <customer>» (or return/collection) — never back to the route list with only a GPS toast; the customer name stays pinned on the sale header while scrolling. Evidence: `van-itinerary-hub-actions.spec.tsx`. INV-VAN-HUB-SALE-SINGLE-VISIT-START.
- **Keep-goods wording, no supervisor PIN (2026-12-27):** the overnight keep-goods checkbox is the rep's own declaration («إبقاء البضاعة المتبقية في السيارة لليوم التالي بإقرار المندوب (تُراجَع بعد الإغلاق)») in the rep settle tab, admin settle modal and server refusal alike — no supervisor approval/PIN wording anywhere in that flow; settlement already asked for no PIN. The supervisor PIN remains only on the smart-discount gate. Evidence: `backend/test/critical/van-rep-self-settle-no-pin.spec.ts` source pins. INV-VAN-KEEP-GOODS-NO-SUPERVISOR-PIN.
- **One searchable van customer picker (2026-12-28):** sale, field return, damaged swap, pre-sales booking, packaging, new-invoice modal and sales-history filter all render the shared `VanCustomerSelect` — one tap opens keyboard + names, typing filters, options are full name then code only with no debt hint. Evidence: `van-customer-select.spec.tsx`. INV-VAN-CUSTOMER-PICKER-SEARCH-ALL.
- **Decimal money/quantity inputs keep the typed draft (2026-12-28):** discounts, paid cash, collection, expense, counted cash and decimal load weights type 2.5 as 2.5 (never 25); Arabic digits convert; a comma amount such as 1,250 stays visible with a clear error and blocks confirm instead of being read as 1; .5 is 0.5. Evidence: `decimal-input.spec.tsx`, `van-decimal-inputs.spec.tsx`. INV-VAN-DECIMAL-INPUT-DRAFT.
- **Settlement expected cash is net of expenses (2026-12-28):** rep settlement expected/match/variance uses collected cash minus trip expenses already paid from custody (collected 1000, expenses 100, counted 900 = match), or the server's already-net expectedCashToRemit when sent. Evidence: `use-settle-money.spec.ts`. INV-VAN-SETTLE-EXPECTED-NET.
- **Claude PR94 remaining money items (2026-12-28):** a late discount is refused after an office return document on the same tenant/invoice and such invoices leave the discountable list (cash 1000, office return 1000, late 400 refused, counters unchanged); eligible-sales screen prices carry the aggregated late discount, line net/tax and sale fees on the same basis submit uses (2x50, late 40 => screen 30, submit accepts exactly 60); return values everywhere (field submit/approve, office return + preview, form total) come from the exact net line and cumulative quantity with the closing return taking the exact remainder only for rounding differences (7x15 discount 5 => 100 not 100.03; 3x10 discount/late 10 => 20 not 20.01, sequential closing 6.66; legacy tax-exclusive 100+14, late 14 => preview and execution 100). Evidence: `van-late-discount-adjustment.spec.ts`, `van-return-method-match.spec.ts` cases 23-27, `sale-return-cash-only.spec.ts` cases 22-24, `return-cart-total.spec.ts`.
- **بند 4 money guards (2026-12-28):** late discount refused while a field return is pending; return caps/legs and unit price net of late discounts at register and approve (100 − 40 = 60 cash/credit/account); line discount allocated once (invoice-level only, old invoices untouched — `docs/reviews/VAN_LINE_DISCOUNT_DOUBLE_COUNT_20261228.md`); damaged swap at the customer's actual price/tier (10 not 50); monthly collections exclude reversed collections; new return refused on a submitted trip (clientTxId retry still confirms the original); rejection needs a real reason and reverses provisional stock from van or the warehouse it was unloaded to; provisional quantity from the server sale-line multiplier with approval correction; account return on an unreviewed InstaPay sale registers but approves only after transfer confirmation. Evidence: `van-return-method-match.spec.ts` cases 18–22, `van-late-discount-adjustment.spec.ts`, `van-item4-money-pin.spec.ts`.
- Quarantined offline collection resolution (2026-12-30, INV-VAN-QUARANTINED-COLLECTION-RESOLUTION): an offline collection whose trip closed before sync posts onto the rep's latest open trip on retry (original trip named in the note); supervisor opens a new trip, rep retries from the failed-outbox banner. Quarantine alert dedup is 24h. Typed-qty inputs are exempt from the double-tap keyboard guard and select only when focused (INV-VAN-QTY-FOCUS-NO-LOOP). Evidence: rep-field-collection-dedup-keys-m8.spec.ts S9, van-rep-device-guards.spec.ts.

- **وجهة استلام نقدية تصفية الفان، تفصيل القنوات الإلكترونية، وإعادة تصنيف قناة التحصيل قبل التصفية (2026-12-31, `INV-TREASURY-DRAWINGS-RECON-VAN-CASH-ROUTING`):**
  - تدعم تصفية رحلة الفان من لوحة الإدارة (`SettleTripAdminDto` / `SettleTripService` / `AdminSettleTripModal`) اختيار `cashDestination` صراحةً: `main_treasury` (الافتراضي: ترحيل مباشر على الخزينة الرئيسية `1111` وحركة `van_trip` دون المساس بأي وردية كاشير POS) أو `own_shift` (درج وردية المشرف المفتوحة باسمه فقط بلا سقوط صامت على وردية كاشير آخر).
  - يعرض تفاصيل وتصفية الرحلة (`van-channel-breakdown.helper.ts`) تفصيلاً قرائياً للقنوات الإلكترونية (إنستاباي / محافظ إلكترونية / تحويل بنكي / بطاقات) من المبيعات و`sale_payments` والتحصيلات غير المعكوسة.
  - إضافة مساري `POST /api/van-sales/admin/collections/:id/reclassify-channel` و`POST /api/van-sales/admin/invoices/:id/reclassify-channel` والنافذة الموحدة `VanReclassifyCollectionModal` (متاحة في تبويب العمليات العكسية وداخل شاشة تفاصيل الرحلة المفتوحة) لتعديل قناة التحصيل أو الفاتورة المدفوعة بالكامل على الرحلات المفتوحة فقط (كاش ↔ إنستاباي/محفظة/تحويل بنكي) بقيد إعادة تصنيف غير قابل للتعديل (`van_field_collection_reclassification` / `van_field_sale_reclassification`) دون المساس بالمخزون أو رصيد العميل؛ ويُمنع التعديل تماماً فور تقديم أو تصفية الرحلة (`TRIP_ALREADY_SETTLED`).
  - **الأدلة:** `backend/test/critical/treasury-drawings-recon-van-cash-routing.spec.ts` (حالات 2، 3، 5، 8) — ومراجع المحاسبة والخزينة في [ACCOUNTING_CAPABILITIES.md](ACCOUNTING_CAPABILITIES.md).
