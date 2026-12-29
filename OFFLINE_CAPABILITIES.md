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
- بجوار البرنامج: `runtime/data` (القاعدة و`uploads` و`secrets.json` — يبقى فارغاً قبل `initdb`)، `runtime/license` (المرآة المحلية لملف الترخيص `license.zslic` وساعة `monotonic.json`)، `runtime/backups`، `runtime/logs` (ويشمل طابور التنبيه الصامت `telemetry-queue.ndjson`).

<a id="offline-desktop-telemetry"></a>
### التبليغ الصامت لأعطال إلكترون
- طابور NDJSON محلي صامت (`frontend/electron/desktop-error-telemetry.cjs`) يلتقط أعطال العملية الرئيسية والواجهة والباك المحلي وPostgreSQL وفشل التحديث وأعطال كود الطباعة (مع استبعاد أعطال الطابعات والهاردوير) ويرفعها للسحابة بتوقيع `Ed25519` (`X-ZS-License`) عند توفر الإنترنت، بينما تمر أجهزة `lan_client` عبر `lan_server`. التفاصيل الكاملة والأدلة في المالك المعتمد: [التشغيل والنشر والأداء والنسخ الاحتياطي](RUNTIME_CAPABILITIES.md#runtime-silent-system-error-telemetry).

<a id="offline-desktop-licensing"></a>
### الترخيص والتفعيل
- **حفظ مرآوي مزدوج (`Dual Mirror`) لملف الترخيص `license.zslic` و`monotonic.json`:** يُحفظ الكود الموقّع (`Ed25519`/`RSA-SHA256`) في `runtime/license/license.zslic` بجوار البرنامج (على قرص التثبيت مثل `D:`) وبالتوازي في `C:\ProgramData\ZSystems\license.zslic` (`frontend/electron/activation-gate.cjs` + `frontend/electron/main.cjs` + `backend/src/modules/activation/utils/license-file-store.ts` + `activation.service.ts`).
- **البقاء بعد إعادة تثبيت Windows بدون إتاحة النسخ لجهاز آخر:** التحقق المربوط بـ 2 من 3 مكونات هاردوير (`MachineGuid` / `boardBios` / `disk`) يسمح باستمرار التفعيل من `runtime/license/license.zslic` بعد فورمات `C:` وترميم `ProgramData` تلقائياً عند الإقلاع، بينما يُرفض أي مجلد منسوخ لجهاز آخر (0 من 3) دون ترميم.
- بقية سياسات التفعيل والهوية في [الهوية والأمان وعزل الشركات](PLATFORM_CAPABILITIES.md) وموديول `activation`.

<a id="offline-desktop-printing"></a>
### الطباعة
- طباعة الإيصالات والملصقات وفتح الدرج تتم من Electron: `silent-print.cjs` يختار طابور Windows الحراري (`thermal-label-printer.cjs` و`thermal-spool-runner.cjs`) ثم Chromium، وفتح الدرج عبر `kick-drawer.ps1`.
- لا يعاد إرسال المستند تلقائياً إلا عند التأكد أنه لم يُرسل شيء (لم تبدأ خدمة الطابور، أو فشلت الكتابة إليها، أو فشل صريح). عند انتهاء المهلة أو انقطاع الخدمة بعد الإرسال تعود النتيجة «غير مؤكدة».
- الطباعة المتعثرة أو غير المؤكدة تظهر في الكاشير بزر «طباعة متعثرة»: العدد والعنوان وإعادة الطباعة والتجاهل. القائمة تحتفظ بآخر 5 مستندات وتنبّه عند حذف الأقدم، ولا تبقى بعد إغلاق الصفحة.
- فاتورة مطعم محفوظة بدون إنترنت (النسخة السحابية) تطبع تذكرة المطبخ محلياً مرة واحدة عند مفتاح الطباعة التلقائية بعد الترحيل، ولا تُطبع ثانية عند المزامنة.
- عند تعذر التأكد من وصول طلب طابعة الشبكة للخادم يظهر تنبيه بمراجعة المطبخ بدلاً من طباعة نسخة محلية.
- حفظ الإعدادات لا يغيّر طابعة هذا الجهاز المختارة سابقاً إلا إذا تغيّرت قيمة الطابعة نفسها في هذا الحفظ.

## الحدود وقرارات المالك

- التثبيت الافتراضي لكل مستخدم في مجلد قابل للكتابة. قاعدة البيانات تعمل دائماً من `runtime/data`؛ مجلد تثبيت غير قابل للكتابة يوقف الإقلاع عند تشغيل القاعدة، ومتغير `Z_DATA_DIR` لا ينقلها.
- حزمة التشخيص الشهرية ترفع تلقائياً عند توفر الإنترنت.
- نطاق العمل بدون إنترنت قرار مالك: [docs/OWNER_DECISIONS.md](docs/OWNER_DECISIONS.md) (ADR-01).

## التحقق

- `desktop-mode-isolation-guard` · `desktop-cloud-leak-guard` · `desktop-migration-upgrade-guard` · `desktop-migration-upgrade-data` · `desktop-migration-backup-safety` · `electron-secrets-window` · `backup-interrupted-leftovers` · `electron-print-outcome` · `kitchen-printer-send` · `desktop-licensing-hardening` (في `backend/test/critical/`) · `scripts/test-electron-activation-gate.cjs` (3/3 نجاح محلي في 2026-12-29).
- لم يُشغّل تطبيق Electron ولا بناء إنتاجي في هذه الجولة.
