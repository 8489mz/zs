# قدرات قلب الكاشير والتسعير (POS)

[فهرس النظام](SYSTEM_CAPABILITIES.md) · [الخريطة المعمارية](SYSTEM_BLUEPRINT.md) · [قواعد التوثيق](docs/capabilities/README.md)

## النطاق وملكية التوثيق

دليل الصيانة لشاشة الكاشير ومسار البيع والتسعير. تفاصيل قدرات المبيعات تبقى في [المبيعات ونقاط البيع](SALES_CAPABILITIES.md) (مالك موديول `sales`).

**مجالات مرتبطة:** [التسعير والعروض](PRICING_CAPABILITIES.md) · [المرتجعات](RETURNS_CAPABILITIES.md) · [المخزون](INVENTORY_CAPABILITIES.md) · [الفان](VANS_CAPABILITIES.md)

<a id="cap-pos-safe-maintenance-guide"></a>
## دليل الصيانة والتعديل الآمن

المسارات المختصرة: `sl/` = `backend/src/modules/sales/`، و`cs/` = `sl/services/create-sale/`، و`fe/` = `frontend/src/features/pos/`.

### أ) مسار البيع (`sl/services/create-sale.service.ts`)

قبل المعاملة: منع التكرار، وشروط طلب المتجر والاستبدال، و`normalizeSalePayload`، و`cs/resolve-pos-trip-attribution.ts`، و`cs/assert-pos-rep-route.ts`. ثم ست مراحل داخل معاملة واحدة بهذا الترتيب:

| المرحلة | الملف | مسؤوليتها |
| --- | --- | --- |
| 1 | `cs/load-sale-context.ts` | العميل، الفرع والمخزن، أقفال المخزون، فرادة فاتورة الأوفلاين |
| 2 | `cs/prepare-sale-items.ts` | الوحدة، السعر المسموح، قائمة الأسعار، بوابة تغيير السعر، المخزون |
| 3 | `cs/compute-totals-and-gates.ts` | الضريبة، سقوف الخصم، رسم الخدمة، الإجمالي، أرضية البيع، خصم النقدي |
| 4 | `cs/allocate-tenders-and-delivery.ts` | الدفعات، الوردية، الائتمان، التوصيل، بوابات الإرسال |
| 5 | `cs/insert-sale-and-stock.ts` | صفوف الفاتورة وسطورها، حركة المخزون والدفعات |
| 6 | `cs/finalize-sale.ts` | الولاء، القيد المحاسبي `postSale`، تثبيت منع التكرار |

تعديل الفاتورة وإلغاؤها مسار منفصل: `sl/services/sales-edit-and-cancel/`. قاعدة تسري على البيع تُراجع هناك أيضاً.

### ب) من يملك ماذا، وما الذي يُعدَّل معاً

| الموضوع | السيرفر | الشاشة | ما يقفل التطابق |
| --- | --- | --- | --- |
| سعر السطر وشرائح العميل | `sl/services/sale-line-allowed-price.ts` للبيع والتعديل والتعليق، فوق `calculateAllowedSaleUnitPrice` | `fe/lib/pos-domain/pos-domain-pricing.ts` | `sale-line-price-rules.spec.ts`، و`pos-line-price-parity.spec.ts` في الطرفين وملف `backend/test/fixtures/pos-line-price-cases.json`؛ وللفان `van-line-price-cases.json` |
| العروض | `pickBestApplicableOffer` و`calculateOfferAdjustedPrice` (نفس الملف) | `pos-domain-offers.ts` | نفس ملف حالات السعر |
| قوائم الأسعار | `sl/engines/price-list-resolution.engine.ts` و`sl/services/price-lists.service.ts` | `fe/hooks/usePosPriceListPricing.ts` و`fe/lib/pos-domain/pos-domain-price-list.ts` | `prompt4-modifiers-price-lists.spec.ts`، `pos-price-list-preview.spec.ts`، `usePosPriceListPricing.spec.tsx` |
| سقف الخصم | `sl/engines/price-list-discount-cap.engine.ts`، قراءة الإعداد `sl/helpers/pos-discount-cap-settings.helper.ts`، البوابتان في `sl/services/sales-stock-and-pricing.helper.ts` | مربعات الخصم والـ PIN | `pos-discount-cap-resolution.spec.ts`، `closure-batch1-s2-price-list-cap.spec.ts` |
| الإجماليات والضريبة | `backend/src/common/utils/invoice-totals.ts` و`tax-engine.ts`، `sl/engines/sale-tax-rate.engine.ts`، `sale-service-charge.engine.ts`، `invoice-discount.engine.ts` | `fe/lib/pos-cart-totals.ts` و`pos-modifier-totals.ts` | `pos-invoice-totals-parity.spec.ts` في الطرفين وملف `pos-invoice-totals-cases.json` |
| الدفعات | `sl/engines/sale-tender.engine.ts` و`pos-submit-gates.engine.ts` | `fe/contracts.ts` ومكونات `pos-checkout-payment/` | `sales-writer-create.spec.ts`، `prompt4-sale-gates.spec.ts` |
| المخزون | `backend/src/common/utils/location-stock-ledger.ts` و`stock-movement-writer.ts` | حد الكمية في `pos-domain/` | [STOCK_MOVEMENTS_WRITES](docs/STOCK_MOVEMENTS_WRITES.md) |
| المرتجع والاستبدال | `backend/src/modules/returns/`، `sl/engines/pos-exchange.engine.ts` | شاشات المرتجع | `sales-writer-cancel-edit.spec.ts` للإلغاء والتعديل |
| الوردية والدرج | `backend/src/modules/cash-drawer/` | `fe/hooks/usePosWorkspaceDerived.ts` و`usePosWorkspaceMutations.ts` | `commercial-flow-open-shift.spec.ts` |
| الأوفلاين (سحابة فقط) | `sl/engines/pos-offline-sale.engine.ts`، `sl/services/pos-offline-device.service.ts` | `fe/lib/pos-offline-sync.ts`، `pos-offline-vault.ts`، `fe/hooks/usePosOfflineSync.ts` | `pos-offline-payload-parity.spec.ts` |

قاعدة: أي تغيير في حساب السعر أو الإجمالي يُعدَّل في الطرفين في نفس الـcommit، مع إضافة حالة لملف الحالات المشترك. لا تغيّر توقع حالة قائمة لتمرير الاختبار.

<a id="cap-pos-price-rules"></a>
## قواعد السعر والخصم

- **دالة واحدة:** البيع والتعديل وتعليق الفاتورة تحسب السعر المسموح من `sl/services/sale-line-allowed-price.ts`: الشريحة من نوع العميل المحفوظ، ومعامل الوحدة من قاعدة البيانات.
- **قوائم الأسعار:** قائمة العميل، وإلا الافتراضية (ومنها العميل العابر)، بقواعد الصنف ثم قواعد التصنيف. التعديل يطبق نفس حكم سقف الخصم وأرضية البيع.
- **القائمة والعرض لا يتراكمان:** في شريحة التجزئة يأخذ العميل الأقل بينهما، والسطر الذي يكسبه العرض لا يحاسب كسطر قائمة. شرائح الجملة ونصف الجملة والآجل لا تأخذ العروض العامة.
- **السعر الخاص للقطعة:** عرض `price` على وحدة معاملها M يساوي القيمة × M. لا تغيير في عروض `fixed` و`bundle` على الوحدات الأكبر.
- **التقريب:** سعر الشريحة × المعامل يُقرّب بخانات المنشأة قبل تطبيق العرض، في الطرفين.
- **سقف خصم الكاشير:** يُقاس على الصافي بعد خصومات السطور في البيع والتعديل والتعليق وبوابتي الجمع. سقف مناديب الفان يبقى على الإجمالي قبل خصم السطور.
- **انتظار التسعير:** الإتمام والتعليق ينتظران تسعير القائمة. إن تغيرت الأسعار أثناء الانتظار يراجع الكاشير الإجمالي ويعيد التأكيد، وإن فشل التسعير تظهر رسالة ويعيد المحاولة.
- **الأوفلاين:** سعر محصّل أعلى من المسموح ليس تخفيضاً ولا يُرفض عند المزامنة.
- **الضريبة والاعتماد:** «الأسعار تشمل الضريبة» من إعداد `taxMode` عند البيع ومن الفاتورة المحفوظة عند التعديل. إعفاء فاتورة منشأة خاضعة للضريبة يحتاج صلاحية أو رمز مدير مقبول، وكذلك اعتماد العقود الدورية. يقفل ذلك `sale-tax-authority-and-mode.spec.ts` و`subscription-approval-and-conversion-tax-mode.spec.ts`.

### ج) قواعد الأنشطة: أين تعيش وأين لا تدخل

- **المطعم:** السيرفر `sl/services/sales-restaurant-and-serials.service.ts`، `sl/helpers/restaurant-modifier-contract.helper.ts`، `sl/services/restaurant-fnb/`، خدمات KDS والطاولات. الشاشة: مكونات الطاولات والإضافات تحت `fe/components/`.
- **التجزئة:** السلوك الافتراضي للمسار العام (باركود، وزن، سيريال).
- **الجملة:** شرائح السعر وقوائم الأسعار أعلاه؛ التوزيع الميداني في [الفان](VANS_CAPABILITIES.md).
- **الصيدلية:** خصم الدفعات بالأقرب انتهاءً يُستدعى من المرحلة 5 عبر `deductPharmacyBatchesFefo`.
- **الديسكتوب:** لا طابور أوفلاين (`buildOfflineSale` يرفض)، ومراحل البيع والتعديل لا تقرأ وضع التشغيل.
- **لا يدخلها منطق نشاط:** `fe/lib/pos-domain/`، `pos-cart-totals.ts`، `pos-modifier-totals.ts`، `sl/engines/`، `sales-write.helper.ts`. ملفات التسعير في الشاشة نقية: بلا React ولا store ولا API.

يحرس ذلك `backend/test/critical/pos-activity-boundary.spec.ts`: ملف جديد يقرأ النشاط أو زيادة العدد في ملف مسجل تُفشل الاختبار. انقل الشرط إلى ملف النشاط ومرّر للمحرك القيمة المحسوبة. عند نقص العدد خفّضه في الاختبار.

### د) طلبات شائعة

| الطلب | الصعوبة | الملفات | الفخاخ |
| --- | --- | --- | --- |
| نوع خصم أو عرض جديد | صعب | `sales-write.helper.ts`، `pos-domain-offers.ts`، `pos-domain-helpers.ts` (`getOfferType` يعتبر المجهول نسبة)، شاشة تعريف العرض، وهاتف الفان `van-line-price.utils.ts` | أضف حالات لملفي الحالات؛ التقريب بخانات المنشأة (2 أو 3) |
| طريقة دفع جديدة | صعب | `SalePaymentDto`، `normalizeSalePayload`، `sale-tender.engine.ts`، القيد `postSale`، الوردية والدرج، `fe/contracts.ts` | القناة المجهولة في `normalizeSalePayload` تتحول إلى نقدي |
| حقل جديد على الإيصال | متوسط | `fe` ثم `frontend/src/lib/pos-printing.ts` و`pos-printing/template-document.ts`، وإعادة الطباعة من استعلام الفاتورة `sales-query` | الطباعة مشتركة مع كل الأنشطة؛ الحقل غير العائد من السيرفر يختفي عند إعادة الطباعة |
| إعداد جديد | متوسط | شاشة الإعدادات وschema و`buildSettingsUpdatePayload`، ثم قوائم القراءة والكتابة في موديول الإعدادات، ثم قارئه في البيع | مفتاح تقرؤه مراحل البيع من خريطة الإعدادات يجب أن يدخل `SALE_SETTING_KEYS` في `sales-write.service.ts` |
| سلوك لعميل (مستأجر) واحد | متوسط | إعداد جديد قيمته الافتراضية مغلقة + الصف السابق | لا تكتب معرّف أو اسم منشأة في الكود؛ الحارس يرفض مقارنة معرّف المنشأة بنص ثابت |

### هـ) أماكن سقوط الحقل الجديد بصمت

1. `buildPosSalePayload` و`buildLegacyPosSalePayload` في `fe/contracts.ts`: قائمة حقول صريحة.
2. `normalizeSalePayload` في `sl/helpers/sales-payload.helper.ts`: ما لا يُنقل لا يصل للمراحل. أما غياب الحقل من الـDTO فيرفض الطلب بـ400 (`forbidNonWhitelisted`).
3. الإدخال في `insert-sale-and-stock.ts`، وإعادة بناء السطر في `buildPreparedSaleItem`.
4. تعديل الفاتورة: `update-sale.service.ts`، و`fillOmittedFieldsFromStoredSale` في `edit-stored-fields.ts` (ما لا ترسله شاشة التعديل قد يُصفَّر).
5. الفاتورة المعلقة: `held-sale.dto.ts`، `sales-held.service.ts`، `fe/lib/pos-held-snapshot.ts`، ومسودة السلة `pos.persistence.ts`.
6. إعادة إرسال الأوفلاين: أضف الحقل لحالة في `pos-offline-payload-parity.spec.ts`.
7. قراءة الفاتورة (`sales-query`) ثم الطباعة وشاشة العميل `buildCustomerDisplayItems`.

انشر السيرفر قبل الشاشة، واجعل الحقل اختيارياً.

- ترحيل زيادة الدفع لحساب العميل (2026-12-27): عند دفع أكثر من المتبقي تحصيله في الكاشير يختار الكاشير صراحة «باقي نقدًا للعميل» (الافتراضي) أو «ترحيل الزيادة لحساب العميل» لعميل مختار؛ الزيادة الإلكترونية للحساب فقط وبدون عميل تُرفض. رصيد المتجر السابق يُستهلك أولاً تلقائياً ويظهر في شاشة الدفع، والزيادة المرحلة تخصم من الحساب القديم أولاً ثم تصبح دفعة مقدمة (رصيد دائن). كتلة حساب العميل المجمّدة على الفاتورة تُطبع A4 وحراري وتُخفى بإعداد `printShowCustomerBalance` (مجموعة الإجماليات في إعدادات الطباعة، افتراضياً ظاهر). التفاصيل المحاسبية في [المبيعات](SALES_CAPABILITIES.md).

- Drawer raw cash-in approval (2026-12-30): `cash_in` posts revenue (7100), so a non-manager actor needs a named manager's account password; the shared PIN and the actor's own password are refused, an omitted movement type no longer defaults to `cash_in`, and every posted `cash_in` is audited with actor + approver. `safe_replenishment` (safe to drawer) stays secret-free by owner decision; outbound types unchanged. Implementation: `cash-drawer-write.service.ts`, `helpers/cash-drawer.helper.ts`. Evidence: `drawer-money-in-no-password.spec.ts`, `drawer-disbursement-gate-boundary.spec.ts` A6, `cash-drawer.helper.spec.ts` (targeted, passed 2026-12-30; CI pending).
