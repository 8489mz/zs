# قدرات التقارير والتحليلات

[فهرس النظام](SYSTEM_CAPABILITIES.md) · [الخريطة المعمارية](SYSTEM_BLUEPRINT.md) · [قواعد التوثيق](docs/capabilities/README.md)

## النطاق وملكية التوثيق

هذا هو ملف تفاصيل **التقارير والتحليلات** المعتمد للتحديثات القادمة. مسارات الملكية: `backend/src/modules/reports/`

**حالة الدليل:** أُعيد تنظيم الوثائق في 25 أكتوبر 2026؛ لم تُعد اختبارات التشغيل في عملية النقل. نسب الجاهزية والتواريخ داخل السجلات المنقولة ادعاءات تاريخية بنطاقها، وليست اعتماداً جديداً. تحقق من الكود والاختبار والـcommit قبل اعتماد أي حالة.

**مجالات مرتبطة:** [المحاسبة والخزينة والقيود](ACCOUNTING_CAPABILITIES.md) · [المخزون والمستودعات](INVENTORY_CAPABILITIES.md) · [المبيعات ونقاط البيع](SALES_CAPABILITIES.md)

## التحديثات الحالية

<a id="cap-reports-wave4-scope-parity"></a>
### نطاق الفروع وتطابق الأرقام في التقارير (الموجة 4 — 2026-12-25)
- **نطاق الفرع (INV-REPORTS-BRANCH-SCOPE):** التقارير واللوحة ونظرة المدير والـ pivot والموظفون والخزينة تقرأ فروع المستخدم فقط (`user_branches` + الفرع الافتراضي)، وطلب فرع خارجها يرجع 403 `BRANCH_SCOPE_FORBIDDEN`. المالك والمدير بلا تقييد. المستخدم بلا أي فرع مخصص ما زال يرى كل الشركة (قرار مالك معلّق). مديونيات العملاء والموردين على مستوى الشركة ولا تظهر في اللوحة للمستخدم المقيّد.
- **الصلاحيات:** `net_profit` والمصروفات والمخزون في `pivot/execute` تتطلب `reports` أو `accounting` أو `dashboard`؛ وسطور `audit_logs` في تفاصيل الموظف تتطلب `audit`.
- **اليوم:** التاريخ المجرد `YYYY-MM-DD` يعني يوم المستأجر كاملاً في كل التقارير والـ pivot وفحوص الإقفال.
- **التطابق:** عكس الصرف النهائي يُخصم من 6900؛ نظرة المدير تخصم مرتجعات الفان؛ أعمار الديون تُحسب من دفتر الأستاذ المساعد (الأحدث أولاً) مثل `aged-debts.service.ts`؛ التقريب بخانات عملة الدفاتر.
- **حدود معروفة:** كميات المخزون الإجمالية وقائمة النواقص بدون تحديد موقع، وتوقع الطلب، ما زالت على مستوى الشركة.
- **المصدر:** `backend/src/common/utils/report-branch-scope.util.ts`، `backend/src/modules/reports/`، `backend/src/modules/manager-actions/manager-dashboard.service.ts`.
- **التحقق:** مراجعة كود وفحص أنواع فقط؛ لم تُشغَّل اختبارات.

عند تعديل قدرة، حدّث وصفها في مكانها أو أضف سجلاً بمعرّف ثابت: السلوك والحدود، مصادر الكود، الاختبارات ونتائجها الفعلية، تاريخ التحقق والـcommit. اربط المجالات المتأثرة دون نسخ تفاصيلها.

<a id="cap-van-field-returns-in-reports"></a>
### إدراج مرتجعات الفان الميدانية المعتمدة في تقارير الربحية والتجميع اليومي (Approved Van Field Returns in Commercial Reports & Daily Rollups — 2026-12-02)
- **السلوك والحدود:**
  - احتساب المرتجعات الميدانية المعتمدة حصراً (`van_field_returns.status = 'approved'`) وتكلفة البضاعة المرتجعة (`returnedCogs` من تكلفة سطر البيع المجمدة `sale_items.cost_price` أو تكلفة الصنف × معامل الوحدة عبر استعلامات مجمعة بلا N+1) ضمن ملخص التقارير وصافي الربح (`buildReportSummaryAggregates`)، وسلاسل الرسم البياني اليومية (`buildSalesPurchasesSeriesComponents`)، والتجميع التجاري اليومي (`DailyCommercialRollupService.computeAndStoreDailyRollup`)، مع احترام كامل فلاتر النطاق (`branchId`, `locationId`, `userId`, `deliveryRepId`, `discountedOnly`) وتجاهل المرتجعات المعلقة أو المرفوضة، وتخطي الجدول بأمان عبر `to_regclass` في بيئات الاختبار المصغرة.
- **مصادر التنفيذ:** `backend/src/modules/reports/helpers/reports-van-returns.helper.ts`، `backend/src/modules/reports/helpers/reports-summary.helper.ts`، `backend/src/modules/reports/helpers/reports-series.helper.ts`، `backend/src/modules/reports/services/daily-commercial-rollup.service.ts`.
- **الاختبارات والحالة (2026-12-02، على قاعدة `7fcd0f9c`):** أُضيفت حالة التحقق (Case 6b) في `backend/test/critical/van-profit-rep-reporting.spec.ts` لإثبات تطابق `netProfitReport` و`DailyCommercialRollupService` مع المرتجعات المعتمدة وتجاهل المعلقة؛ **التشغيل الفعلي للبناء والاختبارات والحراس مؤجل لخطوة التحقق والتسليم بناءً على سياسة التنفيذ.**
- **مجالات مرتبطة:** [التوزيع الميداني والفان — تحصين الموجة الأولى](VANS_CAPABILITIES.md#cap-wholesale-van-wave1-hardening).

<a id="cap-sales-all-items-time-and-shift-receipt"></a>
### مبيعات كافة الأصناف بالساعة وريسيت أصناف الوردية 80mm (Full Sold Items Report, Auto-24h Time Filter & Shift Sold-Items Receipt — 29 November 2026)
- **السلوك والحدود:**
  1. **فلتر التاريخ والساعة بضبط 24 ساعة تلقائي (`/reports/sales`):** إضافة خانتي الوقت (`input[type="time"]`) بجانب تاريخ «من» و«إلى» في `ReportsRangeCard.tsx` مع ضبط تلقائي لحدود الـ 24 ساعة (`00:00` ← `23:59`) عند اختيار اليوم أو تغيير التاريخ فقط، وإتاحة تعديل الساعة يدوياً للأنشطة والمطاعم التي تغلق بعد منتصف الليل (مثل `12:00 م ← 03:30 ص`) مع استثناء ملخص القيود اليومي عند تفعيل نطاق ساعات مخصص.
  2. **تطوير بطاقة «مبيعات الأصناف» وإزالة قيد الـ 10 أصناف في تقرير المبيعات:** إضافة المعامل `includeAllProducts=true` في `GET /api/reports/summary` (`resolveSummaryProductsLimit` بسقف آمن `2000` صنف وبإجمالي SQL تجميعي واحد)، مع مبدّل على الشاشة (`أعلى 10` / `كل الأصناف`) وترتيب فوري تنازلي (`الأعلى إيراداً` / `الأكثر كمية`) وبحث داخلي؛ وتشمل الطباعة (`80mm` ريسيت حراري و`A4`) وتصدير Excel كافة الأصناف المباعة في الفترة مع النطاق الزمني الدقيق ووقت الطباعة والتقفيلة المالية الكاملة.
  3. **تقرير ريسيت مبيعات أصناف الوردية 80mm (`GET /api/cashier-shifts/:id/sold-items`) وتنقية ريسيت `X / Z`:** نقطة نهاية تجميعية تستخدم نفس قاعدة إسناد مبيعات الوردية (`shiftSaleCashAttribution`) مع تطبيق حظر الإغلاق الأعمى لرتبة `cashier` (`403 BLIND_CLOSE_FORBIDDEN`)، وربط طباعة الريسيت الحراري (`shift-sold-items-receipt.ts`) من قائمة الوردية بشاشة الكاشير (`PosWorkspaceHeaderShiftControls.tsx`) وشاشة إغلاق ومراجعة وسجل الورديات (`CashDrawerCloseForm.tsx`، `CashDrawerShiftsCard.tsx`، `CashDrawerReviewDialog.tsx`)؛ مع استبعاد صفوف فواتير البيع النقدي الفردية (`sale-tt-*`) من القسم `[2]` في `cash-drawer-receipt.ts` وفصل تحصيلات العملاء الآجل (`cp-*`) عن الإيداع اليدوي، وفصل تصميم `X-Report` الاسترشادي (بدون ترويسة إغلاق مكررة أو أعمدة الإقرار/الفارق أو صندوق القرار التنفيذي وتوقيعات الإغلاق) عن `Z-Report` النهائي الكامل.
- **مصادر التنفيذ:**
  - الباك إند: `backend/src/modules/reports/dto/report-query.dto.ts`، `backend/src/modules/reports/helpers/reports-summary.helper.ts`، `backend/src/modules/reports/reports.service.ts`، `backend/src/modules/cash-drawer/helpers/shift-sold-items.helper.ts`، `backend/src/modules/cash-drawer/cash-drawer-compute.service.ts`، `backend/src/modules/cash-drawer/cash-drawer-reads.service.ts`، `backend/src/modules/cash-drawer/cash-drawer.service.ts`، `backend/src/modules/cash-drawer/cash-drawer.controller.ts`.
  - الفرونت إند: `frontend/src/features/reports/lib/reports-format.ts`، `frontend/src/features/reports/components/ReportsRangeCard.tsx`، `frontend/src/features/reports/api/reports.api.ts`، `frontend/src/features/reports/hooks/useReportsOverview.ts`، `frontend/src/features/reports/hooks/useReportsWorkspaceController.ts`، `frontend/src/features/reports/hooks/useReportsWorkspaceActions.ts`، `frontend/src/features/reports/components/reports-section.types.ts`، `frontend/src/features/reports/components/sections/SalesReportSection.tsx`، `frontend/src/styles/partials/wave6-final-polish.css`، `frontend/src/lib/api/cash-drawer.ts`، `frontend/src/shared/utils/shift-sold-items-receipt.ts`، `frontend/src/features/pos/components/pos-workspace/pos-workspace-header/PosWorkspaceHeaderShiftControls.tsx`، `frontend/src/features/cash-drawer/components/cash-drawer-forms/CashDrawerCloseForm.tsx`، `frontend/src/features/cash-drawer/components/CashDrawerShiftsCard.tsx`، `frontend/src/features/cash-drawer/components/CashDrawerReviewDialog.tsx`.
- **التحقق (2026-11-29):** نجاح `backend tsc -p tsconfig.build.json --noEmit` و`frontend tsc --noEmit` (`0` أخطاء)، وفحص صلاحيات الباك إند `check:permissions`، واختبارات الباك إند `shift-sold-items.helper.spec.ts` و`reports-summary.helper.spec.ts` و`reports-discount-profit.spec.ts` و`architecture-guard.spec.ts` و`performance-hot-paths.spec.ts` و`pos-live-sale-audit-hardening.spec.ts`، وكافة اختبارات الواجهة في `src/features/reports` و`src/features/cash-drawer` (`13` ملفاً / `56` اختباراً ناجحاً)، وكافة حراس الواجهة (`qa:perf` و`qa:architecture` و`qa:composition` و`qa:api` و`qa:contracts` و`qa:routes` بـ `0` مخالفات جديدة).
- **مجالات مرتبطة:** [المحاسبة والخزينة والقيود](ACCOUNTING_CAPABILITIES.md) · [المبيعات ونقاط البيع](SALES_CAPABILITIES.md).

<a id="reports-join-boundary-p0a"></a>
### Reporting tenant joins — P0-A security follow-up, 2026-10-25
`reports.service.ts` now joins sales/returns to their line items on matching tenant and ID to prevent cross-tenant aggregates through invalid historical references.

[Audit evidence](docs/reviews/PLATFORM_CORE_SECURITY_P0A_20261025.md) — code review and tests authored only; **not executed**.

## فهرس الأقسام المنقولة

- [19. لوحات ذكاء الأعمال والرسوم البيانية المتقدمة (Executive BI Charts & Business Intelligence)](#cap-045)
- [45. الملخص التنفيذي واللوجستي اليومي للمدير عبر واتساب (WhatsApp Daily Executive & Logistics Digest)](#cap-070)
- [46. لوحة التحليلات التنفيذية والشبكة المتوازنة (Executive BI Symmetrical Grid)](#cap-071)
- [179. محرك التقارير المحورية وتحليل البيانات المرن (Dynamic Pivot & Custom BI Reports)](#cap-213)

## السجل المنقول من الفهرس المركزي

الأرقام القديمة محفوظة كمرجع تاريخي وقد تتكرر؛ المعرّفات `cap-*` فريدة وثابتة. التكرار السابق لا يعني وجود ميزتين.

<a id="cap-045"></a>
<!-- migrated:cap-045:start -->
## 19. لوحات ذكاء الأعمال والرسوم البيانية المتقدمة (Executive BI Charts & Business Intelligence)
* **حالة الوحدة العامة:** 🟢 مكتمل 100%
* **مسارات الكود:** `frontend/src/features/dashboard/components/ExecutiveBiGrid.tsx`, `frontend/src/features/dashboard/pages/DashboardPage.tsx`, `frontend/src/features/dashboard/components/DashboardExecutiveHero.tsx`, `frontend/src/features/dashboard/components/DashboardDailyDecisionGrid.tsx`
* **المكتبات والتقنيات:** `recharts`, `PieChart`, `Pie`, `Cell`, `Tooltip`

| الميزة التفصيلية | الحالة | نسبة الإنجاز | ملفات التنفيذ الأساسية | الشرح وملاحظات العمل |
| :--- | :---: | :---: | :--- | :--- |
| **مخطط توزيع قنوات وطرق التحصيل الحقيقي بدون بيانات وهمية (Zero-Mock Donut Chart)** | 🟢 | 100% | `ExecutiveBiGrid.tsx` | مخطط دائري مجوف (Donut Chart) يعتمد حصرياً 100% على الأرقام الحقيقية لقنوات التحصيل (كاش، نقاط بيع POS، متجر إلكتروني، آجل)، مع **حذف كامل لأي أرقام افتراضية وهمية (Mock Fallback)**؛ في حال عدم وجود مبيعات تظهر حالة فارغة مؤسسية أنيقة توضح أنه لا توجد مبيعات مسجلة بعد. |
| **تأثير الرسم الحركي الانسيابي لمخطط التحصيل (Animated Sweeping Donut)** | 🟢 | 100% | `ExecutiveBiGrid.tsx` | تأثير رسم حركي انسيابي (Circular Sweeping SVG Animation) يبدأ من قمة الدائرة 90° ويلتف مع عقارب الساعة -270° في 1.3 ثانية، مع معالجة أبعاد فورية ومباشرة تمنع الوميض. |
| **الشريط التنفيذي النحيف المدمج (Slim Executive Metric Strip)** | 🟢 | 100% | `ExecutiveBiGrid.tsx` | شريط أبيض موحد فائق النحافة مدمج بارتفاع 42px يجمع مؤشرات الأداء الأساسية (متوسط سلة المبيعات، هامش مجمل الربح ونسبته المئوية، وصافي الربح التشغيلي) بعد إزالة الازدواجية وكروت الكاش المكررة. |
| **تحليل القطاعات الأكثر مساهمة في الإيرادات** | 🟢 | 100% | `ExecutiveBiGrid.tsx` | شبكة بطاقات مصغرة مضغوطة ومنسقة (تأتي 3 ثم 2 في السطر) مع شريط تقدم بصري ومؤشرات المساهمة المالية. |
| **مركز اتخاذ القرارات المضغوط المتجاوب (Compact Decision Grid)** | 🟢 | 100% | `DashboardDailyDecisionGrid.tsx`, `DashboardPage.tsx` | تحويل كافة قوائم المنتجات الأكثر ربحية ومبيعاً ومديونيات العملاء والموردين وحركات اليوم المالية والمخزون إلى شبكات كروت متجاوبة مضغوطة (2 إلى 3 في السطر الواحد) مما قلص المساحة الرأسية بنسبة 60% مع منع التكرار. |
| **الالتزام بالدستور البصري والتمدد الكامل (Z-Systems Visual Constitution)** | 🟢 | 100% | `DashboardPage.tsx`, `DashboardExecutiveHero.tsx` | إلغاء قيود العرض الثابتة (`maxWidth`) وتمدد الصفحة بنسبة 100%، وتطبيق التصميم المؤسسي الناصع ببطاقات بيضاء ناصعة (`#ffffff`) وحدود خفيفة (`#e2e8f0`) وحذف الكروت المكررة بنهاية الصفحة لتجربة مستخدم فائقة السرعة. |

---


<!-- migrated:cap-045:end -->

<a id="cap-070"></a>
<!-- migrated:cap-070:start -->
## 45. الملخص التنفيذي واللوجستي اليومي للمدير عبر واتساب (WhatsApp Daily Executive & Logistics Digest)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Light Enterprise Theme & Symmetrical 2-Column Grid).
* **روابط الوصول السريع:** `/settings/daily-digest`.
* **مسارات الكود الأساسية:**
  * **الباك إند (Backend):** `backend/src/modules/settings/controllers/daily-digest.controller.ts`, `backend/src/modules/settings/services/daily-digest.service.ts`
  * **الفرونت إند (Frontend):** `frontend/src/features/settings/api/daily-digest.api.ts`, `frontend/src/features/settings/components/workspace-sections/SettingsDailyDigestSection.tsx`, `frontend/src/features/settings/components/workspace-sections/SettingsDailyDigestSection.spec.tsx`
* **الميزات والقدرات المفعلة:**
  1. **الجدولة التلقائية الليلية (Automated Nightly Dispatch):** إرسال تقرير ليلي تلقائي بدون تدخل بشري في التوقيت المحدد (الافتراضي 11:30 مساءً) إلى رقم هاتف واتساب المدير أو المالك.
  2. **بلوك المبيعات والنشاط اليومي (Sales & Revenues Block):** كشف إجمالي المبيعات، عدد الفواتير، السيولة النقدية (كاش)، شبكات وماكينات الدفع، المحافظ وإنستاباي، والأصناف الأكثر مبيعاً خلال اليوم.
  3. **بلوك أذون الصرف والإمداد للمحل (Store Dispatch & Supply Block):** كشف تفصيلي بأذونات الصرف المنقولة من المستودع الرئيسي لصالة المحل مع الكميات واسم المشرف المعتمد.
  4. **بلوك نواقص المستودع الحرج (Warehouse Critical Shortages Block):** قائمة بالأصناف التي نفدت أو أوشكت على النفاد في المستودع لإصدار أوامر شراء فورية للموردين.
  5. **محاكي رسالة واتساب الحية التفاعلي (Interactive Live WhatsApp Simulator):** محاكي فوري مطابق لتطبيق واتساب يحدّث نص الرسالة وأقسامها وتوقيتها مباشرة أثناء تعديل الخيارات في النموذج.
  6. **التوافق التام مع دستور النظام البصري وصفر إيموجي (Visual Constitution & 0 Emojis):** بطاقات بيضاء مؤسسية نظيفة (`#ffffff`)، شبكة متوازنة بعمودين متناظرين (`1fr 1fr`)، زر إجراءات كحلي ملكي (`#170e5e`)، استبدال كلي لوسوم Tailwind غير المدعومة بتنسيقات داخلية قياسية مستقرة، واستخدام حصري لأيقونات SVG من `@/shared/components/icons/AppIcons`.

---


<!-- migrated:cap-070:end -->

<a id="cap-071"></a>
<!-- migrated:cap-071:start -->
## 46. لوحة التحليلات التنفيذية والشبكة المتوازنة (Executive BI Symmetrical Grid)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (Symmetrical 2-Column Grid & 0 Emojis).
* **روابط الوصول السريع:** `/dashboard`
* **مسارات الكود الأساسية:**
  * **الفرونت إند (Frontend):** `frontend/src/features/dashboard/components/ExecutiveBiGrid.tsx`, `frontend/src/features/dashboard/components/ExecutiveBiGrid.spec.tsx`
* **الميزات والقدرات المفعلة:**
  1. **الحفاظ الدائم على توازن العمودين (Balanced 2-Column Grid Consistency):** تثبيت تقسيم الشاشة الثنائي المتطابق (50% - 50%) لكارت "توزيع قنوات وطرق التحصيل" وكارت "أعلى القطاعات مساهمة في الإيرادات والربحية" ومنع تمدد أو تشوه أي كارت منفرداً.
  2. **حالة فارغة مؤسسية أنيقة (Enterprise Empty State):** عند فتح حساب جديد أو عندما تكون قاعدة البيانات فارغة (قبل تسجيل أول مبيعات)، يظل الكارت ظاهراً في مكانه محافظاً على الهيكل الجمالي، مع عرض رسالة توجيهية أنيقة وأيقونة SVG رسمية (`BarChartIcon`) توضح أن القطاعات الأكثر ربحية ستظهر تلقائياً بمجرد تسجيل الفواتير أو استيراد بيانات النشاط التجاري.
  3. **تغطية شاملة باختبارات الوحدة (100% Unit Test Coverage):** اختبارات Vitest للتحقق من العرض الثنائي المتزامن في حالة وجود بيانات مبيعات حقيقية، وفي حالة النظام النظيف الفارغ.
  4. **إحكام وتناسق بطاقات الأصناف الأكثر مبيعاً (Top Selling Items Balanced Grid):** ضبط شبكة ثنائية متوازنة (2x2) لكارت "أعلى أصناف اليوم مبيعاً" في `DashboardPage.tsx` لمنع تداخل أو طفو المبالغ المالية خارج إطار الكارت نهائياً، مع تقليم أسماء المنتجات الطويلة بسطرين (`-webkit-line-clamp: 2`)، وتثبيت المبالغ المالية على اليسار مع العملة الرسمية (`ج.م`) وبادجات الترتيب التنازلي الأنيقة (#1 بالكحلي الملكي `#170e5e`، و #2 و #3 و #4)، والانهيار السلس لعمود واحد على شاشات الجوال الضيقة.

---


<!-- migrated:cap-071:end -->

<a id="cap-213"></a>
<!-- migrated:cap-213:start -->
## 179. محرك التقارير المحورية وتحليل البيانات المرن (Dynamic Pivot & Custom BI Reports)
* **حالة الوحدة / المعيار:** 🟢 مكتملة ومحمية بنسبة 100% (29 سبتمبر 2026).
* **المسار:** `/reports/pivot-builder`.
* **المشكلة المعالجة:**
  - القضاء على جمود التقارير الثابتة أحادية البعد؛ وتمكين المحاسبين والمديرين وصناع القرار من استكشاف واستقراء أي مؤشر مالي أو تشغيلي (إجمالي مبيعات، صافي أرباح، كميات، عدد العمليات، متوسط قيمة الفاتورة) وتقاطعه بحرية تامة مع أي أبعاد (الفروع، العملاء، الموردين، المناديب، الأصناف، تصنيفات البضائع، الشهور، الأيام، وطرق السداد) في مصفوفات تفاعلية متعددة المستويات.
* **الهندسة والحلول المنفذة:**
  1. **هجرة قاعدة البيانات (2040000000172_custom_bi_pivot_reports.ts):**
     - إنشاء جدول قوالب التقارير المخصصة (`custom_bi_pivot_reports`) مع عزل المستأجر الصارم (`tenant_id`) ودعم حفظ إعدادات الأبعاد والمصادر والفلاتر وتثبيت التقارير المفضلة لمديري النظام.
  2. **محرك التجميع الرياضي الصافي (pivot-aggregation.engine.ts):**
     - محرك حسابي نقي وخالٍ من الآثار الجانبية يطبق خوارزميات التجميع والجدولة المتقاطعة (Cross-Tabulation Matrix)، واحتساب مجاميع الصفوف، مجاميع الأعمدة، الإجمالي العام، ومتوسطات القيم بدقة سنتورية.
     - ترتيب هرمي تنازلي فوري لصفوف الجدول حسب المساهمة المالية الأعلى.
     - اختبارات وحدة شاملة (`backend/test/pivot-aggregation-engine.spec.ts`) تغطي 6 سيناريوهات للمصفوفات والأرباح والكميات وحالات الصفرية بنجاح 100%.
  3. **خدمة الباك إند متعددة المصادر (dynamic-pivot.service.ts & reports.controller.ts):**
     - استعلام تجميعي ذكي عبر 4 مصادر بيانات رئيسية: المبيعات والفواتير (`sales`) على مستوى الترويسة والأصناف، المشتريات والموردين (`purchases`)، المخزون والمستودعات (`inventory`)، والمصروفات وحركات الخزينة (`expenses`).
     - نقاط نهاية آمنة: `POST /api/reports/pivot/execute`، `GET /api/reports/pivot/templates`، `POST /api/reports/pivot/templates`، و `DELETE /api/reports/pivot/templates/:id`.
  4. **واجهة المستخدم التفاعلية (PivotBuilderPage.tsx & PivotGridTable.tsx):**
     - منشئ تقارير متكامل بعرض 1280px القياسي يتيح اختيار مصدر البيانات، بُعد الصفوف، بُعد الأعمدة، المؤشر المحسوب، والفترة الزمنية.
     - شريط وصول سريع للقوالب المحفوظة يتيح استدعاء أي تقرير مخصص بنقرة واحدة.
     - جدول محوري بريميوم يدعم التظليل الحراري التلقائي (Heatmap) للقيم المرتفعة، والتمرير الأفقي المحمي بدون كسر الصفحة.
     - إمكانية تصدير التقرير المحوري إلى ملف `CSV` منسق باللغة العربية بنقرة واحدة، وخيار الطباعة المباشرة.
     - نافذة معيارية لحفظ القوالب المخصصة (`SavePivotTemplateModal`).
* **الملفات المتصلة:**
  - `backend/src/database/migrations/2040000000172_custom_bi_pivot_reports.ts`
  - `backend/src/database/database.types.ts`
  - `backend/src/modules/reports/engines/pivot-aggregation.engine.ts`
  - `backend/test/pivot-aggregation-engine.spec.ts`
  - `backend/src/modules/reports/dto/dynamic-pivot.dto.ts`
  - `backend/src/modules/reports/services/dynamic-pivot.service.ts`
  - `backend/src/modules/reports/reports.controller.ts`
  - `backend/src/modules/reports/reports.module.ts`
  - `frontend/src/features/reports/api/dynamic-pivot.api.ts`
  - `frontend/src/features/reports/components/pivot/PivotGridTable.tsx`
  - `frontend/src/features/reports/components/pivot/SavePivotTemplateModal.tsx`
  - `frontend/src/features/reports/pages/PivotBuilderPage.tsx`
  - `frontend/src/features/reports/routes.tsx`
* **التحقق البرمجي:**
  - اختبارات الوحدة للمحرك: `backend/test/pivot-aggregation-engine.spec.ts` بنجاح 100% لكافة سيناريوهات التقارير 1D و 2D وحساب الأرباح والكميات.

---


<!-- migrated:cap-213:end -->

### P0-C tenant minor-unit partner financial reports (2026-10-25; review branch)

- `backend/src/modules/reports/services/reports-summary.service.ts` now passes validated tenant book precision into the customer/supplier balances and ledger summaries (SQL and compatibility paths); `reports-balances.helper.ts`, `reports-partner-ledger.helper.ts` and `reports-ledger.helper.ts` accept optional 2/3-digit precision with 2-digit defaults for existing callers.
- Regression tests in `backend/test/infra/reports-balances.helper.spec.ts`, `reports-ledger.helper.spec.ts` and `reports-partner-ledger.helper.spec.ts` cover 0.001 customer/vendor balances, available credit, aggregated totals and opening/closing amounts.
- Other reports/UI formatting and full cross-module integration require separate acceptance. No global P0-C signoff is claimed.

- Added disposable PostgreSQL acceptance for the full source → supplier ledger → partner balance report path after an actual 0.002 KWD pharmacy purchase, ensuring thousandths survive the API response. Evidence: `backend/test/acceptance/core-accounting.postgres.spec.ts` (result pending at new commit SHA).
- Prompt 9 (2026-12-22): 366-day report/recompute cap (partner statement exempt: bounded page + SQL totals, since-the-beginning stays); food-waste, menu-engineering, debt-aging and forecast aggregate in SQL with explicit ceilings. Pinned by prompt9-memory-pagination.spec.ts.

- Van-critical P1 (2026-12-23): daily commercial rollup profit uses posted sales only (draft/pending/cancelled and their COGS excluded) and sales/returns net of tax in both prices-include-tax modes; cash/credit channel totals stay gross. Previously stored rollup rows need a range recompute to reflect this. Evidence: `backend/test/critical/van-critical-p1-price-list-floor-rollup.spec.ts` (written, not run locally).
- 2026-12-26: the daily rollup is computed by the financial summary itself (`buildReportSummaryAggregates`), so it includes services, operating materials and ledger-only operating totals, skips import-capitalised expenses and excludes courier fee and tip pass-throughs. `sales_total` includes services and `expenses_total` carries the ledger-only operating net. Stored rows change only when recomputed with `recomputeRollupsForRange`. Pin: `profit-parity-across-reports`.

### Report/GL number parity (2026-12-25)

- Net operating profit (summary, dashboard, manager overview) also takes the ledger-only operating entries (payroll accrual, stock losses and counts, depreciation, cash-drawer movements and similar) and ledger other income; capitalised import expenses are excluded from operating expenses (`reports-gl-operating.helper.ts`). Accounting financial summary shows 71xx revenue as «إيرادات أخرى», not as sales.
- Dashboard customer/supplier debt is the sum of positive balances of active partners (same definition as the balances tab); the returns card and export show sale returns only; the invoice debt reversal includes approved on-account van field returns.
- Manager actions follow the report branch scope (invoices, installments, online orders, pharmacy batches by stock location); branch-restricted users get no customer balance insights. The stagnant-product last-sale date stays company-wide because product stock is company-wide. Products and van suspicion alerts have no branch dimension and stay tenant-wide.
- Menu engineering uses the historical sale-line cost (per sold unit) and nets both return documents and approved van field returns. The pivot sales «total_amount» is net of tax, freelance delivery and tips, after returns, at item and invoice level; pivot expenses exclude capitalised import expenses.
