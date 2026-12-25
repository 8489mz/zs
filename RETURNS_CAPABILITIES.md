# قدرات المرتجعات

[فهرس النظام](SYSTEM_CAPABILITIES.md) · [الخريطة المعمارية](SYSTEM_BLUEPRINT.md) · [قواعد التوثيق](docs/capabilities/README.md)

## النطاق وملكية التوثيق

هذا هو ملف تفاصيل **المرتجعات** المعتمد للتحديثات القادمة. مسارات الملكية: `backend/src/modules/returns/`

**حالة الدليل:** أُعيد تنظيم الوثائق في 25 أكتوبر 2026؛ لم تُعد اختبارات التشغيل في عملية النقل. نسب الجاهزية والتواريخ داخل السجلات المنقولة ادعاءات تاريخية بنطاقها، وليست اعتماداً جديداً. تحقق من الكود والاختبار والـcommit قبل اعتماد أي حالة.

**مجالات مرتبطة:** [المبيعات ونقاط البيع](SALES_CAPABILITIES.md) · [المشتريات والموردون](PURCHASES_CAPABILITIES.md) · [المخزون والمستودعات](INVENTORY_CAPABILITIES.md) · [المحاسبة والخزينة والقيود](ACCOUNTING_CAPABILITIES.md)

## التحديثات الحالية

عند تعديل قدرة، حدّث وصفها في مكانها أو أضف سجلاً بمعرّف ثابت: السلوك والحدود، مصادر الكود، الاختبارات ونتائجها الفعلية، تاريخ التحقق والـcommit. اربط المجالات المتأثرة دون نسخ تفاصيلها.

## نقطة البداية من التنفيذ

لم يكن لهذا المجال قسم مستقل في السجل القديم؛ لا يعني ذلك عدم وجوده.

مرتجعات البيع والشراء وربط البنود بالمصدر وحركة المخزون وتسوية الطرف والترحيل. المصدر: `backend/src/modules/returns/returns.service.ts`. راجع أيضاً ملفات المبيعات والمشتريات والمخزون والمحاسبة قبل تغيير الدورة.

حالة التغطية: وصف حدود من خريطة النظام، وليس تدقيقاً تفصيلياً أو نتيجة اختبارات جديدة. يلزم استكمال قائمة العمليات واختبارات كل عملية أثناء مراجعة المجال.

### P0-C 2026-10-25 — KWD/OMR return and partner settlement precision (review branch)

- Sales and vendor return sources now use tenant monetary minor units for cumulative line-value allocation, credited/refunded amounts and historical inventory cost movements. Refund tender split and supplier payable allocation preserve 0.001; `AccountingPostingService` uses the same digits for return journal line aggregation. Additive migration 259 widens posted return values without lossy rollback.
- Critical pure tests verify 0.001 returns and receivable/cash tender routing. Disposable real PostgreSQL acceptance covers return source, AR/AP, physical stock and posted balanced journals. Results pending on the new SHA; partial refunds, taxed multi-item mixed tenders, exchanges and historical reconciliation remain open.

### INV-RETURN-CONDITIONAL-DISCOUNT-FORFEIT 2026-11-12 — وضعا مرتجع لخصم الفاتورة: السعر الأصلي أو إلغاء الخصم

- خصم الفاتورة (header) قد يكون مشروطاً بكمية الصفقة (صفقة bundle) أو عاماً، والسيستم لا يعرف أيهما، فالاختيار بيد التاجر في كل مرتجع — زراران جنب بعض قبل الحفظ: (1) "إرجاع بالسعر الأصلي" يرد صافي السطر المسجل بعد توزيع الخصم (267 للقطعة) والخصم يفضل سارياً على الباقي؛ (2) "إرجاع بإلغاء الخصم" يلغي خصم الفاتورة بالكامل ويعيد تسعير القطع المتبقية بالسعر الأصلي؛ المبلغ المسترد = إجمالي الفاتورة − ما سبق رده من بضاعة − صافي الباقي بالسعر الأصلي (مرساة على مستوى الفاتورة، فالمرتجعات المتتابعة تبقى دقيقة حتى بعد رد سابق بالقاعدة التناسبية القديمة). مثال مثبت: 3×300=900، خصم 100، مدفوع 800 — رد قطعتين = 533.33 بالسعر الأصلي و 500 بإلغاء الخصم، رد قطعة = 266.67 و 200. لا يُرد بسعر القطعة الإجمالي أبداً. الوضع المختار يُسجَّل على مستند المرتجع (`header_discount_mode`، والقيمة الملغاة تُسجَّل فقط عند اختيار وضع الإلغاء فعلاً).
- شاشة المرتجع تعرض المبلغين من معاينة الخادم (المدفوع، الباقي بالسعر الأصلي، المحسوبان، سقف التسوية الودية) قبل الحفظ، ولا تحسب أي مبلغ محلياً. تجاوز ودي محدود حتى سعر القطع المرتجعة الإجمالي، بسبب واضح واعتماد مدير لغير الأدمن (الأدمن: تنبيه فقط)، ويسري على الرقم المختار أياً كان الوضع؛ يُسجَّل كبندي `goodwill_amount`/`goodwill_reason` منفصلين مع `forfeited_header_discount` على مستند المرتجع (ترحيل 0318). إلغاء الخصم مع الاستبدال مرفوض (FORFEIT_EXCHANGE_NOT_SUPPORTED). القطع المرتجعة ترجع بتكلفتها المجمدة؛ القيد والخزنة يتبعان الإجمالي المعاد تسعيره. خصم السطر يبقى على القطع المحتفظ بها ويُعكس على المرتجعة.
- المصدر: `backend/src/modules/returns/engines/conditional-header-discount-return.engine.ts`، `backend/src/modules/returns/returns.service.ts` (computeForfeitForReturn)، `frontend/src/features/returns/components/ReturnsCreateModal.tsx` + `ReturnsWorkspace.tsx`.
- الاختبار: `backend/test/critical/returns-conditional-discount-forfeit.spec.ts` (محرك E1–E8 + خدمة S1–S12 على PGlite: الوضعان 500/200 مقابل 533.33/266.67، التسوية الودية في الوضعين، رفض الكاشير في الوضعين، تفاعل خصم السطر 170/200، المرتجع المتتابع، الاستبدال) — أخضر محلياً؛ إثبات الإزالة: إبقاء الخصم حياً على القطع المحتفظ بها يعطي 533.33 فيفشل السبك. `ReturnsCreateModal.spec.tsx` (7 حالات: الزراران والتبديل والتسوية الودية لكل وضع). النتائج النهائية على الـSHA الجديد بعد الدفع؛ لم تُختبر حياً بعد النشر، والعميل الأوفلاين يحتاج بناء exe جديد.

### INV-RETURN-IMPORT-ALLOCATION-TYPE-COLUMN 2026-11-12 — ضمان وجود عمود allocation_type لجدول تخصيصات مبيعات الاستيراد

- دالة `restoreImportLotsFromSalesReturn` في `import-lot-allocation.helper.ts` تقوم بالفلترة على `import_sale_allocations.allocation_type = 'sale'`. في قواعد البيانات التي تم إنشاؤها بدون هذا العمود (أو بحالة تسبق الترحيل 0239)، كان أي مرتجع مبيعات غير مركب يفشل بالخطأ 500 في `ReturnsService.createSaleReturn`.
- ترحيل إضافي `2040000000320_import_sale_allocations_allocation_type.ts` يضمن إضافة العمود `allocation_type VARCHAR(50) DEFAULT 'sale'` باستخدام `ADD COLUMN IF NOT EXISTS` مع التراجع الآمن `DROP COLUMN IF EXISTS`، لحماية أي قاعدة بيانات قديمة أو منشأة يدوياً.
- المصدر: `backend/src/database/migrations/2040000000320_import_sale_allocations_allocation_type.ts`، `backend/src/modules/import-sales/helpers/import-lot-allocation.helper.ts`.
- الاختبار: `backend/test/critical/import-sale-allocations-allocation-type.spec.ts` (تطبيق الترحيل على جدول بدون العمود، التحقق من قراءة الصفوف السابقة بقيمة 'sale'، إدخال صفوف جديدة بنوع 'return'، التحقق من قابلية الإعادة idempotency والتراجع down) — أخضر محلياً؛ `backend/test/critical/returns-conditional-discount-forfeit.spec.ts` — أخضر.

### مرتجع نقدي بعد تسوية رحلة الفان 2026-12-06

- السلوك الحالي والحدود: مرتجع البيع العام (POST /returns) على فاتورة فان رحلتها مسوّاة يُرفض نقدياً بالكود RETURN_CASH_REFUND_AFTER_SETTLEMENT (400) قبل أي كتابة، سواء ظهرت حصة نقدية في التوزيع أو دلّت بيانات الفاتورة المخزنة على تحصيل نقدي ميداني (payment_type/payment_channel = cash أو collection_status = prepaid_by_rep) — لأن بيع الفان النقدي/المجزأ يُختم paid_amount صفراً وبدون صف sale_payments. تسوية رصيد العميل (store_credit)، وعكس مديونية فاتورة آجلة صافية، والرحلات المفتوحة تمر كما هي. باقي الاستبدال الفوري النقدي على رحلة مسوّاة يُرفض بنفس الكود، وباقي رصيد العميل يمر. مستقبلي فقط؛ المستندات التاريخية لا تُعاد كتابتها. رسالة الرفض تصل شاشة المشرف بسببها العربي وكودها في أعلى حمولة الخطأ وداخلها معاً، وحتى لو وصلت مغلفة بعمق داخل تفاصيل الخطأ أو خلف رسالة عامة، وإعادة المحاولة بنفس مفتاح العملية تعيد نفس السبب والكود. وعند فشل إنشاء المرتجع ثم تأكيد حالة العملية أن المحاولة فشلت، تعرض شاشة المشرف الرفض المخزن الذي تعيده حالة العملية داخل response مع errorCode، ولا تستبدله برسالة الإرسال العامة.
- مصدر التنفيذ: `backend/src/modules/returns/returns-sale-return.service.ts`، `backend/src/modules/returns/returns-create.service.ts`، `backend/src/common/utils/exchange-return.port.ts`.
- التحقق: `backend/test/critical/sale-return-cash-only.spec.ts` الحالات 9–13 (شكل بيع الفان النقدي الحقيقي بحمولة المشرف الدقيقة، رصيد عميل، رحلة مفتوحة، بيع مجزأ، باقي استبدال) — فشلت الحالة 9 قبل الإصلاح؛ نتيجة التشغيل بعد الإصلاح تُسجَّل في تقرير الحزمة، والتحقق الحي بعد النشر ما زال مطلوباً.
- آخر تحقق: 2026-12-06 على قاعدة c95d2c4b مع تعديلات الحزمة المحلية (لم تُدفع بعد).

- مرتجعات (2026-12-25): فاتورة COD المسوّاة مع المندوب تُعامل كمدفوعة نقداً (مرتجع واستبدال)؛ وجبة وصفة مطبوخة لا تعود للمخزون؛ رسوم المندوب التي أُخذت فعلاً لا تُعكس من 2115 مرة ثانية.
