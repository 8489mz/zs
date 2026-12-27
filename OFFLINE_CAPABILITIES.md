# قدرات النسخة المكتبية والعمل بدون إنترنت

[فهرس النظام](SYSTEM_CAPABILITIES.md) · [الخريطة المعمارية](SYSTEM_BLUEPRINT.md) · [قواعد التوثيق](docs/capabilities/README.md)

## النطاق وملكية التوثيق

هذا هو ملف تفاصيل **النسخة المكتبية (Electron / SELF_CONTAINED)** المعتمد للتحديثات القادمة. مسارات الملكية: `frontend/electron/`، `backend/src/config/app-mode.ts`، `backend/src/database/{migration-runner,pre-migration-backup,desktop-upgrade-errors}.ts`، وخدمات النسخ المحلي في `backend/src/modules/settings/services/settings-backup*.ts`.

**مجالات مرتبطة:** [التشغيل والنشر والأداء والنسخ الاحتياطي](RUNTIME_CAPABILITIES.md) · [الهوية والأمان وعزل الشركات](PLATFORM_CAPABILITIES.md) · [حدود العمل بدون إنترنت](OFFLINE.md) · [دستور العزل](SAAS_ELECTRON_ISOLATION_CONSTITUTION.md)

## التحديثات الحالية

<a id="offline-desktop-modes"></a>
### أوضاع التشغيل
- `standalone`: الواجهة والخادم وقاعدة PostgreSQL على نفس الجهاز.
- `lan_server`: نفس ما سبق ويخدم أجهزة المحل على الشبكة المحلية.
- `lan_client`: واجهة فقط تتصل بالجهاز الرئيسي؛ لا قاعدة ولا خادم محلي.
- كل موديول مفعّل يعمل بدون إنترنت. الإنترنت يلزم للتحديثات والنسخ السحابي والتفعيل والتكاملات الخارجية، وحزمة التشخيص الشهرية التي ترفع عند توفره.
- وضع التشغيل يقرره `isDesktopRuntimeMode` و`scheduler-eligibility.ts`؛ وظائف المنصة السحابية لا تعمل على المكتبي.

<a id="offline-desktop-upgrade"></a>
### مسار الترقية
- العميل قد يقفز عدة إصدارات دفعة واحدة؛ الهجرات تطبق بالترتيب عند الإقلاع.
- الترتيب: فحص أن القاعدة ليست أحدث من البرنامج، ثم نسخة `pg_dump -Fc` قبل أي تعديل، ثم توحيد أسماء الهجرات القديمة، ثم الهجرات.
- قاعدة أحدث من البرنامج: يتوقف قبل تغيير أي بيانات برسالة عربية تطلب تثبيت الإصدار الأحدث.
- فشل الترقية: لا يفتح البرنامج، والرسالة تذكر ملف النسخة الاحتياطية و`backend.log`.
- ملف النسخة لا يأخذ اسمه النهائي إلا بعد نجاح `pg_dump`. تُحفظ أحدث 5 نسخ، وتُحمى أول نسخة من محاولة ترقية متعثرة حتى تنجح ترقية.
- إن لم يوجد `pg_dump` (تخطيط محمول قديم) تسجل رسالة ويكمل التحديث بدون نسخة.

<a id="offline-desktop-backups"></a>
### النسخ الاحتياطي
- المجلد الافتراضي `runtime/backups`، مع مجلد ثانٍ اختياري (قرص آخر أو مجلد متزامن) وآخر 30 نسخة.
- نسخة تلقائية يومية أو أسبوعية حسب الإعدادات، ونسخة أمان عند الإغلاق بحد زمني.
- ملف النسخة (ومثيله في المجلد الثاني) لا يظهر باسمه النهائي إلا مكتملاً. أي ملف مؤقت متبقٍ يحذف عند البدء التالي، وتظهر آخر محاولة «فشلت» مع السبب في الإعدادات.

<a id="offline-desktop-secrets"></a>
### أسرار التثبيت
- `secrets.json` داخل مجلد البيانات، مشفر بخدمة حماية Windows، ويكتب كتابة ذرية.
- إن كان تالفاً أو تعذر فك تشفيره يحفظ باسم مؤرخ بجانبه، وتولد أسرار جديدة حتى يفتح المحل، ويسجل ذلك في `electron.log`. تسجيلات التحقق بخطوتين تحتاج الملف الأصلي.
- إن لم تكن خدمة التشفير متاحة عند الإقلاع يبقى الملف كما هو، وتستخدم أسرار مؤقتة لهذه المرة، ويقرأ الأصلي في التشغيل التالي.
- الملف ليس ضمن النسخ الاحتياطي للمنشأة؛ نقله لجهاز أو مستخدم Windows آخر لا يفك تشفيره.

<a id="offline-desktop-files"></a>
### أماكن الملفات
- بجوار البرنامج: `runtime/data` (القاعدة و`uploads` و`secrets.json`)، `runtime/backups`، `runtime/logs`.

<a id="offline-desktop-licensing"></a>
### الترخيص والتفعيل
- انظر [الهوية والأمان وعزل الشركات](PLATFORM_CAPABILITIES.md) وموديول `activation`.

<a id="offline-desktop-printing"></a>
### الطباعة
- طباعة الإيصالات والملصقات وفتح الدرج تتم من Electron (`frontend/electron/thermal-label-printer.cjs` و`kick-drawer.ps1`). تفاصيل الكاشير والمطبخ تضاف في الجزء التالي من هذه الحزمة.

## الحدود وقرارات المالك

- التثبيت الافتراضي لكل مستخدم في مجلد قابل للكتابة. قاعدة البيانات تعمل دائماً من `runtime/data`؛ مجلد تثبيت غير قابل للكتابة يوقف الإقلاع عند تشغيل القاعدة، ومتغير `Z_DATA_DIR` لا ينقلها.
- حزمة التشخيص الشهرية ترفع تلقائياً عند توفر الإنترنت.
- نطاق العمل بدون إنترنت قرار مالك: [docs/OWNER_DECISIONS.md](docs/OWNER_DECISIONS.md) (ADR-01).

## التحقق

- `desktop-mode-isolation-guard` · `desktop-cloud-leak-guard` · `desktop-migration-upgrade-guard` · `desktop-migration-upgrade-data` · `desktop-migration-backup-safety` · `electron-secrets-window` · `backup-interrupted-leftovers` (في `backend/test/critical/`).
- لم يُشغّل تطبيق Electron ولا بناء إنتاجي في هذه الجولة.
