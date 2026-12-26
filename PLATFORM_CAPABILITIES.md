# قدرات الهوية والأمان وعزل الشركات

[فهرس النظام](SYSTEM_CAPABILITIES.md) · [الخريطة المعمارية](SYSTEM_BLUEPRINT.md) · [قواعد التوثيق](docs/capabilities/README.md)

## النطاق وملكية التوثيق

هذا هو ملف تفاصيل **الهوية والأمان وعزل الشركات** المعتمد للتحديثات القادمة. مسارات الملكية: `backend/src/modules/activation/`، `backend/src/modules/sessions/`، `backend/src/modules/users/`

**حالة الدليل:** أُعيد تنظيم الوثائق في 25 أكتوبر 2026؛ لم تُعد اختبارات التشغيل في عملية النقل. نسب الجاهزية والتواريخ داخل السجلات المنقولة ادعاءات تاريخية بنطاقها، وليست اعتماداً جديداً. تحقق من الكود والاختبار والـcommit قبل اعتماد أي حالة.

**مجالات مرتبطة:** [إدارة المنصة والاشتراكات](SAAS_CAPABILITIES.md) · [التشغيل والنشر والأداء والنسخ الاحتياطي](RUNTIME_CAPABILITIES.md)

## التحديثات الحالية

### الموجة 3 — تدقيق الأمان والعزل والاشتراكات والتراخيص (2026-12-25)

تدقيق بقراءة الكود وفحص `tsc` فقط؛ لم تُشغَّل اختبارات ولم تُكتب اختبارات مخصصة لهذه الإصلاحات.

**أُغلق:**
- P0: `subscription_payment_orders` صار ضمن `PLATFORM_TENANT_TABLES`. كان يمكن تعديل الخطة والمدة داخل نسخة احتياطية ثم استرجاعها ودفع مبلغ أقل. الحزم القديمة التي تحتوي الجدول تُستورد مع تجاهله وتحذير (`BACKUP-PLATFORM-IMMUTABILITY`).
- P1: قفل محاولات PIN في بوابات الموظف والبصمة والمندوب وعميل الشحن كان يُتجاوز بتغيير كتابة الهاتف أو بمسافات في كود المنشأة (`INV-PORTAL-LOGIN-LIMITER-KEY`).
- واجهة: زر إظهار اختياري لكلمة مرور فتح وإقفال الوردية. الحقول نفسها كانت `type=password` قبل الموجة.

**روجع بالقراءة دون عيب P0/P1 مؤكد:** الجلسات وMFA والاستعادة، رتب المستخدمين، عزل `treasury` و`cash-drawer`، ويبهوكات الدفع (الاشتراكات والمتجر)، النسخ والاسترجاع، إدارة المنصة والتصفح كمالك، سجل التلاعب ورادار المالك، IPC في Electron، ويبهوكات واتساب والبصمة والمنصات. لا مفاتيح خاصة في الملفات المتتبعة.

**ناقص أو يحتاج قراراً:**
- ~~قرار المالك: تفعيل الترخيص على سطح المكتب معطل افتراضياً~~ — **أُغلق (2026-12-26):** راجع القسم `#platform-desktop-offline-activation-20261226` أدناه (فرض مزدوج في Electron المعبأ + Backend + `Electron Fuses` + انتقال آمن للعملاء القدامى).
- P2: `PUT /api/users/:id` يسمح للمستخدم بتغيير كلمة مروره دون الحالية، خلافاً لـ`updateProfile`.
- P2: ويبهوك اشتراك XPay وStripe لا يقارن المبلغ المدفوع بسعر الخطة.
- P2: عدّاد قفل PIN في الذاكرة فقط، فيُصفَّر عند إعادة التشغيل. القفل الدائم يحتاج migration.
- لم يُقرأ: سكربتات `portable/tools/launcher` بالكامل، و`backend/scripts`، وواجهات `saas-admin` عدا حقول الأسرار.

<a id="platform-desktop-offline-activation-20261226"></a>
### منظومة تفعيل نسخة Electron الأوفلاين المزدوجة (Ed25519 + 2-of-3 + Electron Fuses + استوديو التشفير — 26 December 2026)
- **السلوك الحالي والحدود:**
  - **بوابة مزدوجة الطبقة:** في البناء المعبأ (`app.isPackaged`) يفرض `frontend/electron/main.cjs` متغير `ACTIVATION_ENFORCED=true` بشكل صلب ويمنع تمرير `ACTIVATION_PUBLIC_KEY` من بيئة ويندوز، وتتحقق بوابة `frontend/electron/activation-gate.cjs` (داخل `resources/app.asar` المحمي بـ `Electron Fuses`: `enableEmbeddedAsarIntegrityValidation` و`onlyLoadAppFromAsar` وتعطيل `enableNodeCliInspectArguments`) من التوقيع قبل تشغيل PostgreSQL والـ Backend.
  - **حماية طبقة الـ Backend:** يسجّل `ActivationModule` الحارس العام `DesktopActivationGuard` (`APP_GUARD`) لحجب كل مسارات الـ API (باستثناء `/api/activation/*` و`/api/runtime/*` و`/health*`) حتى يتوفر ترخيص Ed25519 صالح، مع كاش 60 ثانية.
  - **رمز طلب واحد وقاعدة 2-من-3 فعلية:** يعرض الجهاز رمز طلب مضغوطاً واحداً (`ZSR1-...` بـ Base32 وCRC-16) يحمل الهاشات المختصرة (64-bit) لثلاثة مكونات (`MachineGuid`، و`Board/BIOS` بعد تنقية قيم OEM الوهمية، وأول قرص ثابت مع استبعاد أقراص `USB`/`Removable`). التفعيل يتحمل استبدال مكوّن واحد (هارد أو فورمات ويندوز أو ماذربورد) ويغلق عند نقل النسخة لجهاز آخر.
  - **الاستمرارية والنسخ الاحتياطي وساعة الجهاز:** يُحفظ الكود الموقّع خارج قاعدة البيانات في `%ProgramData%\ZSystems\license.zslic` (مع fallback لـ `%APPDATA%`) بالإضافة لمرآته في `settings['activation.license']`؛ ويحفظ `SettingsBackupService` مفاتيح التفعيل المحلية قبل مسح `settings` عند استرجاع النسخة الاحتياطية `.zip`. التراخيص الدائمة (`expiresAt === null`) معفاة تماماً من قفل رجوع ساعة الجهاز (بطارية CMOS)، بينما التراخيص المحددة بمدة تعتمد ساعة رتيبة بسماحية 24 ساعة.
  - **انتقال آمن للعملاء القدامى:** تحديثات OTA تواصل العمل بلا قفل وتختم بصمت `activation.legacyOrigin`؛ التثبيتات الجديدة تكتب علامة `.enforced-install` وتُقفل فورياً (0 أيام سماح)؛ القواعد القديمة المنقولة لمجلد جديد تُعفى على نفس الجهاز إن طابقت `legacyOrigin` (2-من-3) أو تحصل على سماح انتقالي غير معطّل لمدة 14 يوماً (`DesktopActivationGraceBanner`) مع إمكانية إدخال كود دائم من «حول النظام».
  - **أداة المالك الأوفلاين:** `npm run activation:keygen` يولّد مفتاح Ed25519 مشفراً بـ `AES-256-GCM + scrypt` خارج المستودع ويحدّث ملفّي المفتاح العام معاً؛ و`npm run activation:studio` يفتح واجهة محلية مقفولة بكلمة السر على `127.0.0.1` فقط مع سجل عملاء محلي (`issued-licenses.jsonl`).
  - **الحدود الصريحة:** لا يمنع استنساخ آلة افتراضية كاملة بنفس معرفات العتاد، ولا يمنع تعديل البايناري من متخصص هندسة عكسية؛ ويظل `runAsNode=true` مفعّلاً لتشغيل عملية الـ Backend عبر `fork`.
- **حالة التنفيذ:** موجود ومُنفَّذ بالكامل (يتطلب من المالك توليد مفتاح مشفر محلياً وإعادة بناء Electron عند جاهزيته).
- **مصدر التنفيذ:**
  - `backend/src/modules/activation/utils/machine-fingerprint.ts`، `backend/src/modules/activation/utils/license-file-store.ts`، `backend/src/modules/activation/activation.service.ts`، `backend/src/modules/activation/desktop-activation.guard.ts`، `backend/src/modules/activation/activation.module.ts`
  - `backend/src/modules/settings/services/settings-backup-desktop.ts`، `backend/src/modules/settings/services/settings-backup.service.ts`، `backend/src/core/tenant-transfer/protected-setting-keys.ts`، `backend/src/core/tenant-transfer/transfer-schema.ts`
  - `frontend/electron/activation-gate.cjs`، `frontend/electron/activation-public-key.cjs`، `frontend/electron/activation-preload.cjs`، `frontend/electron/activation.html`، `frontend/electron/main.cjs`، `frontend/electron/postgres-manager.cjs`، `frontend/package.json`، `scripts/build-electron-release.cjs`
  - `frontend/src/features/activation/pages/ActivationPage.tsx`، `frontend/src/features/activation/hooks/useActivationPageController.ts`، `frontend/src/shared/system/desktop-activation-grace-banner.tsx`، `frontend/src/shared/layout/app-shell/app-shell-main.tsx`
  - `tools/activation-studio/crypto-keystore.mjs`، `tools/activation-studio/keygen.mjs`، `tools/activation-studio/index.mjs`، `tools/activation-studio/server.mjs`، `tools/activation-studio/ui.html`
- **المجالات المتأثرة:** [التشغيل والنشر والأداء والنسخ الاحتياطي](RUNTIME_CAPABILITIES.md) · [الإعدادات والأنشطة والباقات](SETTINGS_CAPABILITIES.md)
- **التحقق (2026-12-26):** شُغِّلت الاختبارات المستهدفة التالية ونجحت بالكامل: `backend/test/critical/desktop-licensing-hardening.spec.ts`، `backend/test/critical/phase1-final-s14-activation-baseline.spec.ts`، `backend/test/critical/backup-restore-integrity.spec.ts`، `backend/test/critical/electron-security.spec.ts`، `scripts/test-electron-activation-gate.cjs`، `scripts/test-electron-release-contracts.cjs` (7/7 نجاح)، و`node scripts/validate-capabilities-docs.mjs`؛ أُجِّل البيلد والحراس الموسعة لأمر المالك.

<a id="platform-password-role-minimums-20261202"></a>
### تحديث الحدود الدنيا لكلمات المرور حسب الدور (12 super_admin / 6 admin / 4 cashier — 2 December 2026)
- **السلوك الحالي:**
  - `super_admin` وكلمة المرور الرئيسية للمطور (`SetDeveloperMasterPasswordDto`): الحد الأدنى **12 حرفاً** (`SUPER_ADMIN_MIN_PASSWORD_LENGTH = 12`).
  - `admin` (مالك/مدير المنشأة، بما في ذلك إنشاء النسخ التجريبية `TrialTenantProvisioningService` والتهيئة الأولى): الحد الأدنى **6 أحرف** (`ADMIN_MIN_PASSWORD_LENGTH = 6`).
  - `cashier` وباقي الأدوار غير الإدارية: الحد الأدنى **4 أحرف** (`MIN_PASSWORD_LENGTH = 4`).
- **مصادر التنفيذ:** `backend/src/core/auth/utils/password-policy.ts`، `backend/src/modules/saas-admin/dto/developer-update-plan.dto.ts`، `frontend/src/config/security.ts`.
- **الاختبارات المنفذة (2 ديسمبر 2026):** `password-policy.spec.ts`، `password-policy-role-minimums.spec.ts`، `profile-password-messages.spec.ts`، `auth.dto.spec.ts`، و`frontend/src/config/security.spec.ts` (3/3 نجاح) — أُجّلت الحراس الشاملة وفحص `tsc` والبيلد لنهاية الجلسة.

عند تعديل قدرة، حدّث وصفها في مكانها أو أضف سجلاً بمعرّف ثابت: السلوك والحدود، مصادر الكود، الاختبارات ونتائجها الفعلية، تاريخ التحقق والـcommit. اربط المجالات المتأثرة دون نسخ تفاصيلها.


<a id="platform-auth-hardening-p0a"></a>
### عزل الصلاحيات وكوكيز Cloud واتساق إنشاء الجلسة — تدقيق مصدر الكود 25 أكتوبر 2026
- السلوك الحالي: `PermissionsGuard` يرفض هوية غائبة ولا يعتبر `super_admin` استثناءً إلا في هوية المنصة المعترف بها. كوكيز Cloud لا تفقد خاصية Secure بسبب Host متحكم فيه العميل. جلسة قاعدة البيانات ترفض اختلاف tenant/account، وإنشاء الجلسة وتحديث المستخدم أصبحا ذريين مع إعادة فحص الحساب المقفل.
- الملفات: `core/auth/guards/*` و`core/auth/services/session.service.ts` و`core/auth/utils/auth-cookie-cleanup.ts` و`sessions.controller.ts`.
- الانحدار المكتوب: `backend/test/critical/platform-auth-boundaries-p0a.spec.ts` و`session-login-atomic-p0a.spec.ts`؛ لم يُغيَّر قبول `infoadmin` في Desktop. أُضيف حد محاولات على `POST /api/auth/login/mfa` إلى `AppModule` ولا يُعطَّل في Cloud بأعلام Desktop، مع `login-mode-boundary-p0a.spec.ts` غير مشغّل.

**الدليل:** [محضر P0-A](docs/reviews/PLATFORM_CORE_SECURITY_P0A_20261025.md). أضيفت اختبارات انحدار فقط، **لم تُشغّل**؛ لا يوجد اعتماد تشغيل أو UAT لهذه التغييرات. لا يُستنتج إغلاق نطاق Platform Core بالكامل.

<a id="platform-session-mfa-followup-p0a"></a>
### MFA/session concurrency boundary — P0-A security follow-up, 2026-10-25
`mfa.service.ts` prevents pending-enrollment writes overriding confirmed MFA. `session.service.ts` locks password-failure counters and binds MFA challenges/new sessions to current password versions; `session-auth.guard.ts` excludes Cloud header fallback; `mfa-secret-cipher.ts` forbids Cloud use of desktop key fallback.

[Audit evidence](docs/reviews/PLATFORM_CORE_SECURITY_P0A_20261025.md) — source fixes and regression cases only; **not executed**.

<a id="platform-portal-burst-limit-p0a"></a>
### حدود المعدل في بوابات الجمهور — P0-A، 25 أكتوبر 2026
`backend/src/app.module.ts` يسجّل `AuthBurstRateLimitMiddleware` لطرق تسجيل دخول بوابات الموظفين والمناديب والعملاء البحريين وكتابة عروض RFQ العامة؛ هذا مكمل وليس بديلًا لتوثيق رموز البوابات. `p0a-public-portal-burst-routes.spec.ts` تحقق انحدار من المصدر فقط، **لم يُشغّل**. مغطاة الواجهات المحددة، وليس كل API public.


<a id="p0a-verified-route-inventory-20261025"></a>
### P0-A CI verification and endpoint coverage boundary — 25 October 2026
Automated controller inventory: `docs/reviews/PLATFORM_CORE_SECURITY_P0A_ROUTE_INVENTORY_20261025.csv` covers 83 module controllers and 1,310 HTTP decorator matches. Guard and permission metadata are hints only; untraced tenant/service/SQL/test evidence is `UNVERIFIED`. Targeted auth and P0-A security regressions, typecheck and architecture/permission checks passed in [isolated CI 40188575959](https://github.com/8489mx/zs/actions/runs/40188575959), not a declaration of whole-project tenant-isolation completeness. Desktop `infoadmin` handling remains unchanged; production Cloud cannot inherit Desktop permissions.

## فهرس الأقسام المنقولة

- [قدرة: الدرع المعماري والحصانة المطلقة لمنصة السوبر أدمن والمستأجر الجذري zs (Super Admin Platform Root Immunity Shield) — ✅ مفعّلة ومكتملة 100% (أكتوبر 2026)](#cap-007)
- [16. الصلاحيات والأمان وإعدادات الفروع (RBAC, Branches & Core Settings)](#cap-042)
- [53. منظومة الهوية الموحدة بالموبايل وعزل المستأجرين الصارم (Zero-Trust Mobile-First Identity & Multi-Tenant Disambiguation)](#cap-078)
- [55. مركز إدارة الهويات والوصول الموحد للعاملين والمناديب والموظفين (Unified Identity & Access Management - IAM Directory)](#cap-080)
- [167. استعادة كلمة المرور الذاتية لمالك المنشأة (Self-Service Password Reset)](#cap-198)
- [169. المصادقة الثنائية — TOTP (Two-Factor Authentication)](#cap-200)

## السجل المنقول من الفهرس المركزي

الأرقام القديمة محفوظة كمرجع تاريخي وقد تتكرر؛ المعرّفات `cap-*` فريدة وثابتة. التكرار السابق لا يعني وجود ميزتين.

<a id="cap-007"></a>
<!-- migrated:cap-007:start -->
### قدرة: الدرع المعماري والحصانة المطلقة لمنصة السوبر أدمن والمستأجر الجذري zs (Super Admin Platform Root Immunity Shield) — ✅ مفعّلة ومكتملة 100% (أكتوبر 2026)
- **الحصانة العميقة على مستوى قاعدة البيانات (PostgreSQL Triggers & Invariants — هجرة 229):**
  - **قفل المستخدم الجذري `zs` (`trg_protect_platform_super_admin`):** حظر نهائي لحذف مستخدم `zs`، أو تغيير اسم المستخدم، أو سحب رتبة `super_admin`، أو نقله إلى أي مستأجر آخر. ومنع أي مستأجر غير منصة الإدارة من تسمية أي مستخدم `zs` أو منحه رتبة `super_admin`.
  - **قفل المستأجر الجذري `zs` (`trg_protect_platform_tenant_record`):** حظر نهائي لحذف أو تعديل معرف مستأجر المنصة المركزية `zs`.
  - **منع التلويث التجاري (`trg_prevent_platform_commercial_pollution`):** حظر فوري لأي محاولة إدراج سجلات تجارية متجرية (`products`, `sales`, `purchases`, `branches`, إلخ) تحت مستأجر المنصة `zs`.
- **حراس الخدمات في الباك إند (Multi-layer Service Guards):**
  - **حظر استرجاع النسخ الاحتياطية (`settings-backup.service.ts`):** حظر قاطع لأي استرجاع للنسخ الاحتياطية على مستأجر المنصة `zs`، وفحص تطابق المستأجر (`envelope.meta.tenantId === scope.tenantId`)، وتجريد وتطهير أي مستخدم يحمل اسم `zs` أو رتبة `super_admin` من ملف النسخة قبل كتابتها للعميل.
  - **حظر نقل واستيراد الحزم السحابية (`tenant-transfer.service.ts` & `tenant-package.ts`):** حظر استيراد أو فك حزم النقل على مستأجر `zs`.
  - **حوكمة إدارة المستخدمين (`users.service.ts`):** حظر تغيير اسم أو حذف أو تخفيض صلاحيات السوبر أدمن في `zs`، وحظر إنشاء مستخدم `zs` لدى الشركات الأخرى.
  - **الترميم الذاتي التلقائي عند بدء السيرفر (`BootstrapAdminService`):** دالة `ensurePlatformSuperAdminIntegrity()` تعمل تلقائياً عند إقلاع السيرفر وتتحقق من وجود مستأجر `zs` ومستخدم `zs` بصلاحيات كاملة غير منقوصة، وتصحح تلقائياً أي تكرار غير نظامي.
- **الحماية البصرية وتجربة المستخدم (UI Shielding):**
  - إيقاف أزرار استرجاع النسخ واستيراد الحزم في واجهة الإعدادات عند الدخول بمستأجر المنصة `zs`، واستبدالها ببطاقة توجيهية رسمية تؤكد حصانة المنصة المركزية.
- **الاختبارات الحرجة والحراس:** `backend/test/critical/platform-superadmin-immunity.spec.ts` تم إنشاؤه ويجتاز كافة الاختبارات بنجاح.


<!-- migrated:cap-007:end -->

<a id="cap-042"></a>
<!-- migrated:cap-042:start -->
## 16. الصلاحيات والأمان وإعدادات الفروع (RBAC, Branches & Core Settings)
* **حالة الوحدة العامة:** 🟢 مكتمل 100%
* **مسارات الكود:** `backend/src/modules/users`, `backend/src/modules/settings`, `frontend/src/features/settings`
* **الجداول في قاعدة البيانات:** `users`, `roles`, `user_permissions`, `branches`, `settings`

| الميزة التفصيلية | الحالة | نسبة الإنجاز | ملفات التنفيذ الأساسية | الشرح وملاحظات العمل |
| :--- | :---: | :---: | :--- | :--- |
| **صلاحيات وأدوار المستخدمين الدقيقة (Granular RBAC)** | 🟢 | 100% | `users.service.ts`, `UsersManagementPage.tsx` | صلاحيات مفصلة لكل زر وشاشة (بيع، خصم، إلغاء، استعراض تكلفة، طباعة تقارير، الخ). |
| **عزل وتطهير رتبة السوبر أدمن التلقائي (Super Admin Isolation & Auto-Sanitization)** | 🟢 | 100% | `2040000000067_sanitize_all_superadmins_except_zs.ts`, `bootstrap-admin.service.ts`, `users.service.ts` | حوكمة أمنية صارمة تعزل رتبة `super_admin` حصرياً للمطور الرئيسي `zs`؛ تشمل ميجرين ترحيل تلقائي وفحصاً دورياً عند إقلاع الباك إند (`BootstrapAdminService`) يحول أي مستخدم رتبته `super_admin` في أي قاعدة بيانات قديمة أو نسخة إلكترون إلى `admin` فورياً، مع الحفاظ التام على كلمة مرور `zs` وبقاء حسابات الكاشير والمستخدمين الآخرين دون أي مساس. |
| **الفروع وتخصيص المخازن والخزائن** | 🟢 | 100% | `branches.service.ts`, `BranchesSettingsPage.tsx` | إنشاء عدة فروع وتعيين مخزن وخزينة وطابعة افتراضية لكل فرع وكاشير. |
| **التوجيه التفاعلي والتوهج البصري لأخطاء الإعدادات (Interactive Error Navigation & Glow)** | 🟢 | 100% | `SettingsMainForm.tsx`, `settings.schema.ts` | توجيه تلقائي باللغة العربية الفصحى عند حدوث أي خطأ في الحفظ، نقل المستخدم مباشرة للتبويب الصحيح، والتمرير السلس لحقل الخطأ، مع إضاءة الكارت بتأثير توهج ناعم نابض (Glow Pulse) وتركيز المؤشر عليه فورياً، وإتاحة أزرار تفاعلية في شريط التنبيهات العلوي للنقر والانتقال لأي حقل ناقص. |
| **النسخ الاحتياطي والاسترجاع الآمن (Backup & Restore)** | 🟢 | 95% | `settings-backup.service.ts`, `SettingsBackupImportSection.tsx`, `BACKUP_RESTORE.md` | أخذ نسخة احتياطية مشفرة بضغطة زر، استرجاع فوري للنسخ من ملفات ZIP/JSON وسجل اللقطات السريعة؛ تم فك القفل في نسختي الإلكترون والدفلبر للمدير المعتمد (`admin` / `super_admin` مع صلاحية `canManageBackups`) مع الحفاظ على الحماية المشددة بطلب كتابة تأكيد الاستعادة `RESTORE BACKUP`.<br/>**تحصين 22 سبتمبر 2026 (O65، RESTORE-1..3):** الاسترجاع كان يكسر ربط القيود بدليل الحسابات وروابط الفروع والأقساط بصمت. صار يعيد كل صف بمعرّفه الأصلي حين يمكن، ويفحص كل المفاتيح الأجنبية قبل الحفظ، ويرفض ويرجع بلا أي تغيير إن بقي سطر يتيم. الصلاحية صارت `canManageBackups` صراحةً (مثل الواجهة). **حد معروف:** نسخة من قاعدة بيانات أخرى تُرفض غالباً بدلاً من أن تُكسر البيانات. جناحا `backup-restore-integrity.spec.ts` و`settings-backup-safety.spec.ts`. |
| **نقل المنشأة بين السحابة والديسكتوب (Cloud ⇄ Desktop Tenant Transfer)** | 🟢 | 90% | `core/tenant-transfer/*`, `tools/zs-backup-tool.ts`, `tenant-transfer.service.ts`, `TenantTransferCard.tsx`, `zsystems-backup.sh`, `zsystems-restore.sh`, هجرة 138 | تصدير كل بيانات المنشأة في ملف واحد (`.zsbak`) واستيرادها في نسخة الديسكتوب لتعمل بدون إنترنت، ثم إعادتها للسحابة كما هي. كل سجل ينتقل برقمه الأصلي، والسجلات الجديدة أوفلاين تاخد نطاق أرقام محجوز للمنشأة. الباك أب الليلي بقى ملف واحد مجمّع ومشفّر (نسخة السيرفر كاملة + حزمة جاهزة لكل منشأة) على Google Drive وأوراكل، والاسترجاع منه مباشرة للسيرفر كله أو لمنشأة واحدة. الشاشة في صفحة النسخ الاحتياطي، وبتقبل حزمة منشأة أو الملف المجمّع وتختار منه المنشأة. أي خلل في سلامة البيانات بيلغي الاستيراد كله من غير أي تغيير. **الناقص:** نسخة احتياطية تلقائية دورية على جهاز المحل وهو أونلاين، وقفل "قراءة بس" على السحابة أثناء العمل أوفلاين (يدوي حالياً: إيقاف المنشأة من لوحة المنصة). جناح `tenant-transfer.spec.ts` (TRANSFER-1..5) |
| **كاش الذاكرة المؤقت الفائق للإعدادات والفروع والمخازن (Settings & Branches In-Memory Caching Engine)** | 🟢 | 100% | `settings.service.ts` | تخزين مؤقت لإعدادات المنشأة والفروع النشطة والمخازن في الذاكرة بـ TTL 3 دقائق مع إبطال فوري للذاكرة (Cache Invalidation) عند أي إضافة أو تعديل أو حذف لضمان سرعة الاستجابة وتفادي آلاف الاستعلامات المتكررة. |
| **التحميل الكسول المخصص لتبويبات الإعدادات (Settings Subsections Lazy Code-Splitting)** | 🟢 | 100% | `SettingsSectionContent.tsx` | فصل التبويبات الفرعية الكبيرة (بوابة الواتساب، التيليجرام، المتجر، التحديثات، تجربة البيانات، الساس) وتحميلها بنظام `React.lazy` و `Suspense` لتقليص حجم كود صفحة الإعدادات الأساسية وتحميلها فورياً. |
| **حوكمة ومزامنة حدود مستخدمي الباقات وإلغاء اختناق نسخة الإلكترون (Plan User Limits Governance & Desktop Subscription Auto-Sync)** | 🟢 | 100% | `user-plan-limit.engine.ts`, `users.service.ts`, `saas-admin.service.ts`, `UserManagementSection.tsx`, هجرة 256 | تحرير سقف المستخدمين للباقة الاحترافية (Pro) إلى 10 مستخدمين وجعل الباقات المتكاملة والشاملة غير محدودة (Unlimited). معالجة الخلل المعماري الذي كان يحبس مستخدمي نسخة الإلكترون في 2 مستخدمين بسبب سجل اشتراك تجريبي/أساسي قديم في `tenant_subscriptions`؛ يشمل ذلك: (1) أولوية باقة المنشأة الفعلية الصريحة على أي اشتراك قديم، (2) آلية استشفاء ذاتي لحظية (Self-healing Auto-Sync) في `getPlanLimitForTenant` لتصحيح سجل الاشتراك في قاعدة البيانات بمجرد زيارة صفحة المستخدمين، (3) مزامنة سجل الاشتراك فوراً عند ترقية أو تعديل الباقة من لوحة المطورين أو إدارة المنصة، (4) هجرة قاعدة بيانات 256 لتحديث سجلات المنشآت الحالية وسقف باقة PRO. جناح `user-plan-limit.spec.ts`. |
| **موافقات أوامر الشراء متعددة المستويات** | 🟡 | مفعلة لأوامر الشراء فقط | `approval-workflow.service.ts`, `purchase-orders.service.ts`, `ApprovalsWorkspacePage.tsx`, هجرة 71 | تأكيد أمر الشراء يطبّق قواعد المبلغ ويُنشئ طلبًا معلقًا؛ مدير آخر يعتمد كل مستوى، والاعتماد النهائي يغيّر الأمر إلى مؤكد داخل معاملة واحدة. الرفض يعيد الأمر إلى مسودة. فواتير المشتريات والمصروفات والخزينة لم تُربط بهذه الدورة بعد، ولا يجوز وصفها بأنها محمية بقواعد الموافقة. أدوار الموافقة المتاحة حالياً هي `admin` فقط؛ الأدوار الإدارية الأخرى غير موجودة في جدول المستخدمين. |


---


<!-- migrated:cap-042:end -->

<a id="cap-078"></a>
<!-- migrated:cap-078:start -->
## 53. منظومة الهوية الموحدة بالموبايل وعزل المستأجرين الصارم (Zero-Trust Mobile-First Identity & Multi-Tenant Disambiguation)
* **حالة الوحدة:** 🟢 مكتمل 100% ومختبر آلياً بنسبة 100% ضد سيناريوهات تداخل الحسابات (0 Emojis & Zero Data Leakage).
* **روابط وشاشات الوصول:** `/login` (شاشة دخول النظام الرئيسية)، `/settings/users` (إدارة المستخدمين والصلاحيات)، `/portal` (بوابة الموظف الذاتية)، `/punch` (بصمة الحضور بالموبايل)، `/driver-portal` (بوابة المناديب وسائقي الفان).
  * **مسارات الكود الأساسية:**
  * **الترحيل وقاعدة البيانات:** `backend/src/database/migrations/2040000000048_add_phone_to_users_and_tenant_disambiguation.ts`, `backend/src/database/database.types.ts`
  * **أدوات التحقق والدول:** `backend/src/core/utils/phone-utils.ts`, `frontend/src/shared/utils/phone-utils.ts`
  * **إدارة المستخدمين:** `backend/src/modules/users/users.service.ts`, `backend/src/modules/users/helpers/users.helper.ts`, `backend/src/modules/users/dto/upsert-user.dto.ts`, `backend/src/modules/users/dto/update-profile.dto.ts`
  * **نظام الجلسات والمصادقة:** `backend/src/core/auth/services/session.service.ts`, `backend/src/modules/sessions/sessions.controller.ts`, `backend/src/modules/sessions/dto/login.dto.ts`
  * **بوابات الموظفين والمناديب:** `backend/src/modules/hr/employee-portal.service.ts`, `backend/src/modules/hr/employee-portal.controller.ts`, `backend/src/modules/hr/mobile-attendance.service.ts`, `backend/src/modules/hr/mobile-attendance.controller.ts`, `backend/src/modules/delivery-reps/delivery-reps.service.ts`, `backend/src/modules/delivery-reps/driver-portal.controller.ts`
  * **الواجهة الأمامية (Frontend):** `frontend/src/features/auth/pages/LoginPage.tsx`, `frontend/src/features/auth/hooks/useLoginForm.ts`, `frontend/src/shared/api/auth.ts`, `frontend/src/features/settings/components/user-management-panels/UserManagementEditorCard.tsx`, `frontend/src/features/settings/hooks/useUserManagement.helpers.ts`, `frontend/src/features/settings/components/user-management.shared.ts`, `frontend/src/features/settings/api/settings.api.ts`, `frontend/src/features/hr/pages/EmployeePortalPage.tsx`, `frontend/src/features/hr/api/employee-portal.api.ts`
  * **مصدر الحقيقة لرموز البوابات:** `backend/src/core/auth/utils/portal-token.ts`, `backend/src/core/auth/utils/tenant-boundary.ts`, `backend/src/core/auth/guards/session-auth.guard.ts`
  * **الاختبارات الآلية الحساسة:** `backend/test/critical/session-auth.spec.ts`, `backend/test/critical/portal-token.spec.ts`, `backend/test/critical/tenant-boundary.spec.ts`, `backend/test/infra/phone-utils.spec.ts`, `backend/test/infra/users.helper.spec.ts`, `frontend/src/features/settings/hooks/useUserManagement.helpers.spec.ts`, `frontend/src/features/auth/pages/LoginPage.spec.tsx`
* **الميزات والقدرات المفعلة:**
  1. **إلغاء ثغرة الاختيار العشوائي `candidates[0]` نهائياً (Zero-Trust Disambiguation):** استئصال الاختيار العشوائي بالكامل؛ في حال وجود تطابق لاسم المستخدم وكلمة المرور بين مستأجرين مختلفين، يرفض النظام الدخول فوراً برمية استثناء صريحة تمنع أي تسريب للبيانات: *"بيانات الدخول مسجلة لدى أكثر من منشأة بنفس كلمة المرور. يرجى تسجيل الدخول برقم الهاتف المحمول أو تحديد كود المنشأة لمنع تداخل الحسابات."*.
  2. **إلزامية رقم الهاتف المحمول ومنع الحفظ بدونه (Mandatory Phone Field Enforcement):** أصبح حقل رقم الهاتف إجبارياً (`*`) في الباك إند (`UpsertUserDto`) والفرونت إند (`validateUserDraft`)؛ ويُمنع نهائياً إنشاء أو تعديل أي مستخدم بدون إدخال رقم هاتف صالح وموثق.
  3. **حقل الهاتف الموحد المدمج والدروب داون البريميوم (Unified LTR Phone Input with Premium Combobox - 0 Emojis):**
     - دمج اختيار الدولة مع رقم الهاتف في **حقل واحد موحد وأنيق** بعنوان `رقم الهاتف المحمول * (Mobile Phone)`، مما يحافظ على التوزيع المتناسق لشبكة حقول المستخدمين (3 أعمدة متزنة).
     - وضع بادج كود الدولة المنسدل على **يسار الرقم** (LTR Layout) وفق المعايير العالمية لكتابة أرقام الهواتف، مع إزالة التكرار البصري للكود.
     - عند النقر على كود الدولة، تفتح القائمة العائمة البريميوم المعتمدة في السستم (`custom-combobox-dropdown` المطابقة لتذاكر الصيانة واستلام الأجهزة والمبنية على `combobox-system.css`) مع التنقل بالأسهم وعلامة فحص SVG للبلد المختار وبدون أي إيموجيز كرتونية.
     - الفاليديشن الذكي التلقائي لكل دولة:
       - **مصر (+20):** تحقق صارم من 11 رقماً تبدأ بـ `010` أو `011` أو `012` أو `015`.
       - **المملكة العربية السعودية (+966):** 9 أرقام تبدأ بـ `5` (أو 10 أرقام تبدأ بـ `05`).
       - **دولة قطر (+974):** 8 أرقام تبدأ بـ `3` أو `5` أو `6` أو `7`.
       - **الإمارات العربية المتحدة (+971):** 9 أرقام تبدأ بـ `5` (أو 10 أرقام تبدأ بـ `05`).
       - **دولة الكويت (+965):** 8 أرقام تبدأ بـ `5` أو `6` أو `9`.
       - **سلطنة عمان (+968):** 8 أرقام تبدأ بـ `7` أو `9`.
       - **مملكة البحرين (+973):** 8 أرقام تبدأ بـ `3` أو `6`.
       - **المملكة الأردنية الهاشمية (+962):** 9 أرقام تبدأ بـ `7` (أو 10 أرقام تبدأ بـ `07`).
       - **دولي / أخرى:** أرقام دولية بين 7 و 15 خانة وفق معيار ITU-T E.164.
  4. **إزالة الشرح الزائد وتوحيد ارتفاعات الصفوف (Zero Whitespace Clutter):** إزالة النص التوضيحي الثابت من أسفل حقل الهاتف لتوحيد ارتفاعات أعمدة الصف الأول تماماً ومنع أي فراغ أو إزاحة رأسية بين الحقول والدروب داون في الصف الثاني، مع الاحتفاظ بـ `title` وتلميح الـ Placeholder الشامل والفحص اللحظي والتحقق الصارم عند الحفظ.
  5. **منع تكرار الهاتف داخل المنشأة (Unique Phone per Tenant):** التحقق المزدوج على مستوى الواجهة وقاعدة البيانات لمنع تسجيل نفس رقم الهاتف لمستخدمين مختلفين داخل المنشأة ذاتها.
  6. **التوليد الذكي لتنويعات البحث بالمطابقة الشاملة (Universal Search Variants Generator):** توليد كافة الصيغ الممكنة للرقم (بالكود الدولي `+20...`، أو بالبادئة المحلية `010...`، أو بالأرقام المجردة) لضمان تسجيل دخول فوري وسلس من شاشة `/login` بأي صيغة يكتبها المستخدم.
  7. **حقل وفهارس الموبايل في قاعدة البيانات:** إضافة عمود `phone` لجدول `users`، وإنشاء فهارس سريعة `idx_users_phone` و `idx_users_tenant_phone` مع الترحيل التلقائي لهاتف المالك من جدول المنشآت `tenants.owner_phone` للحسابات القائمة.
  8. **حماية بوابة الموظفين وبصمة الموبايل (`/portal` و `/punch`):** توحيد شاشتي بوابة الموظف وبصمة الحضور للمطالبة الحصرية برقم الهاتف المحمول (`رقم الهاتف المحمول: مثال: 01012345678`) بدلاً من كود الموظف لمنع أي تضارب أو التباس لحسابات الموظفين بين المنشآت عند تشابه الأكواد والـ PIN الافتراضي، مع الإبقاء على دعم كود الموظف كخيار خلفي حصري عند اقتران الرابط بكود المنشأة (`?c=ragab`).<br/>**تحصين سبتمبر 2026 (المرحلة 17 — البند O20):** رمز الدخول السريع (PIN) كان يُخزَّن **نصاً صريحاً** في قاعدة البيانات (`pin_code VARCHAR(10)`) و**يُعاد ضمن بيانات الموظف** فتعرضه شاشة الملف الشخصي كاملاً — خرق مباشر للثابت الدستوري "صفر كلمات مرور نصية". صار مجزَّأً بـ bcrypt بملح مستقل لكل سجل (هجرة 130 تجزّئ القيم القائمة ثم **تحذف عمود النص الصريح**)، والتحقق عند الدخول يجري بالتوازي على المرشحين بعد ترشيحهم بالهاتف حفاظاً على منطق تعدد المنشآت، ولا يصل الرمز إلى الواجهة إطلاقاً — تُستقبل حالة وجوده فقط (`hasPinCode`).
  9. **حماية وبوابة المناديب وسائقي الفان (`/driver-portal`):** حظر أي تداخل بين المنشآت عند تشابه أرقام هواتف أو رموز PIN المناديب؛ وفي حال تسجيل المندوب لدى أكثر من منشأة بنفس الرقم، تظهر له نافذة اختيار المنشأة (`Tenant Switcher Modal`) لاختيار المحل المراد توصيل طلباته ومتابعة عهدته الآن، مع ظهور شارة اسم المنشأة النشطة وزر `تبديل المنشأة` في ترويسة الشاشة لسهولة التبديل بضغطة زر واحدة ودون أي خلط للعهدة النقدية أو طلبات العملاء.
  10. **الحفظ التلقائي لكود المنشأة في المتصفح (Auto-Remember Last Tenant):** حفظ تلقائي لمعرف المنشأة في التخزين المحلي للمتصفح عند أول تسجيل دخول ناجح على الجهاز، لتسهيل الدخول المستقبلي للكاشير والموظفين دون الحاجة لإعادة كتابته.
  11. **دعم الروابط المباشرة وملصقات الباركود:** دعم معلمات الرابط `?c=companyCode` و `?tenant=companyCode` لتمكين أصحاب الأنشطة من طباعة QR Code للمحل يفتح شاشات الدخول والبوابات مقترنة مباشرة بالمنشأة.
  12. **نافذة اختيار وتبديل المنشأة التلقائية عند تعدد الحسابات (Automatic Tenant Switcher & Account Picker Modal):** عند وجود حساب متطابق للمستخدم لدى أكثر من منشأة بنفس كلمة المرور، يرسل الباك إند كود استثناء `MULTIPLE_TENANTS` مرفقاً بقائمة المنشآت المطابقة (`id`, `name`, `slug`). تظهر في الواجهة نافذة حوارية عائمة مؤسسية راقية ونظيفة (0 Emojis) بعنوان "اختر المنشأة للمتابعة" مع كروت تفاعلية بأسماء وأكواد المنشآت وأيقونات SVG رسمية، تمكّن المستخدم من النقر المباشر على منشأته للدخول فوراً دون أي لبس أو تداخل.
  13. **حقل إدخال كود المنشأة اليدوي وشارة المنشأة المحفوظة (Manual Company Code Input & Switch Badge):** إتاحة شارة ذكية أعلى نموذج تسجيل الدخول عند تذكر منشأة سابقة مع زر "تغيير" لتبديل المنشأة، وزر "+ تحديد كود منشأة معين" لفتح حقل اختياري يتيح للمستخدم كتابة كود أو معرف منشأة محددة يدوياً قبل تسجيل الدخول مع التحقق التلقائي والربط الصارم.
  14. **المعالجة المتوازية الفورية لكلمات المرور (Concurrent High-Performance Verification):** فحص ومطابقة الهاش عبر `Promise.all` لكافة المرشحين بالتوازي بدلاً من الحلقات التتابعية، مما يقلل زمن الاستجابة إلى أجزاء من الثانية.
  15. **التمييز الدقيق بين تعدد المنشآت وتعدد الحسابات الداخلية (Multi-Tenant vs Same-Tenant Disambiguation):** في حال تكرار رقم الهاتف لأكثر من حساب داخل نفس المنشأة، يوجه النظام المستخدم بوضوح لتسجيل الدخول باسم المستخدم الخاص به، بينما يُفعّل نافذة اختيار المنشأة حصرياً عند تعدد المنشآت الفعلية.
  16. **حفظ وتمرير الهاتف الآمن في تعديل المستخدمين (Sanitized User Phone Payload):** دمج حقل `phone` داخل `sanitizeUserPayload` في واجهة إعدادات المستخدمين لمنع أخطاء التحقق (`minLength`) عند التحديث أو التعديل.
  17. **المصدر الموحد لرموز البوابات الخارجية والفشل الآمن للسر (Unified Portal Token Authority & Fail-Closed Secret):** استُخرج توقيع رموز البوابات الثلاث (الموظف `/portal`، البصمة `/punch`، المندوب `/driver-portal`) إلى مصدر حقيقة واحد `backend/src/core/auth/utils/portal-token.ts` بدل ثلاث نسخ متباينة. في وضع `CLOUD_SAAS` **لا يوجد سر افتراضي إطلاقاً**: غياب `SESSION_SECRET` (أو سر أقصر من 16 محرفاً) يرفض إصدار الرموز والتحقق منها معاً برسالة صريحة، بدل التوقيع بمفتاح ثابت مكتوب في الكود. مقارنة التواقيع صارت ثابتة الزمن (`timingSafeEqual`)، وعمر الرمز موحّد في مكان واحد.
  18. **إعادة التحقق الحي من القاعدة عند كل طلب بوابة (Stateless Token Re-Validation):** رموز البوابات بلا حالة وعمرها 30 يوماً ولا تمر على جدول `sessions`، لذلك صار `verifyToken`/`verifyDriverToken` يتأكد على **كل** طلب أن الموظف/المندوب ما زال `active` **وداخل نفس المنشأة المذكورة في الرمز**، ويشتق نطاق المستأجر والفرع من صف قاعدة البيانات لا من حمولة الرمز. الأثر العملي: **إيقاف أو فصل الموظف/المندوب يقطع وصوله فوراً** بدل أن يظل نافذاً حتى انتهاء الرمز.
  19. **العزل الكامل لبيانات بوابة الموظف الذاتية (Employee Portal Tenant Scoping):** كل استعلامات البوابة — الحضور، مفردات المرتب وتسوياته، الإجازات وأنواعها، السلف، والعهد — صارت مقيّدة بـ`tenant_id` إلى جانب `employee_id`، وطلبات الإجازة والسلف تُكتب بنطاق المنشأة صراحة فتظهر لإدارة الموارد البشرية كما هو متوقع، ونوع الإجازة المُرسَل من العميل يُتحقق من أنه نشط ويخص نفس المنشأة قبل قبوله. كما أُصلح احتساب رصيد الإجازات ليقرأ من المصدر الحقيقي `hr_employees.annual_leave_balance` مخصوماً منه الإجازات المعتمدة خلال العام.
  20. **إزالة اعتماد الجلسة من رابط العنوان (URL Session Credential Removal):** أُزيل قبول معرّف الجلسة المُمرَّر عبر `?token=` / `?sessionId=` من رابط العنوان تماماً — لا يُقبل على أي طريقة؛ المصادقة بالكوكي (وBearer / رأس `x-session-id` حيث يُسمح) فقط، فلا يعود رابط مُسرَّب عبر سجلات الوكيل أو سجل المتصفح أو رأس `Referer` صالحاً للمصادقة إطلاقاً.
  21. **إثبات ملكية الطلب قبل أي تأكيد سداد وارد (Webhook Order Ownership Proof):** نقاط الويب هوك الأربعة العامة (Paymob / XPay / Tap / Stripe) في المتجر كانت تبني شرط البحث عن الطلب **شرطياً**، فحمولة لا تحمل إشارة منشأة كانت تنتج بحثاً بـ`order_number` وحده على كل المنشآت — ورقم الطلب تسلسلي **لكل منشأة** (`ON-YYMMDD-0001`) فليس معرّفاً فريداً، وكانت الجملة التالية تقلب الطلب الناتج إلى "مدفوع". صار الحل عبر محرك نقي يفشل مغلقاً: وجود إشارة منشأة يلزم الاستعلام بها، وغيابها لا يقبل إلا معرّفاً صادراً من بوابة الدفع نفسها وبشرط أن يطابق طلباً واحداً بالضبط. وكل تحديث على `online_orders` صار يحمل معرّف المنشأة صراحة. يحرسه جناح `webhook-order-resolution.spec.ts`.
  22. **تفعيل حارس العهد الفعلي عند تصفية نهاية الخدمة (Custody Gate Reactivation):** سجلات العهد العينية كانت تُكتب بلا معرّف منشأة، بينما الحارس الذي يحجب ترحيل المخالصة يعدّ العهد غير المستردة **بمعرّف المنشأة** — فكان يرى صفراً دائماً ولا يحجب أبداً، وكان بإمكان صرف مخالصة نهاية خدمة كاملة لموظف ما زالت بعهدته أصول الشركة بلا إخلاء طرف ولا استقطاع. صارت سجلات العهد تُكتب بنطاق المنشأة، وشاشة المعاينة والحارس يقرآن بنفس النطاق فلا يختلفان، وهجرة 127 ترمّم السجلات القائمة.
  23. **وصول اعتماد الأوفرتايم إلى مسيّر الرواتب (Attendance Exception Approval Path):** استثناءات الحضور المُولَّدة آلياً كانت تُكتب بلا معرّف منشأة، بينما شاشة الاعتماد تجلب الاستثناء بمعرّف المنشأة — فكان اعتماد أي استثناء يعود دائماً بـ"غير موجود". والرواتب لا تحتسب دقائق الأوفرتايم إلا من استثناء بلغ حالة "معتمد"، فكان الأوفرتايم المعتمد لا يصل المسيّر إطلاقاً. أُصلح مصدر الكتابة ورُمِّمت السجلات القائمة.
  24. **قابلية البتّ في طلبات الإجازة المُنشأة من إدارة الموارد البشرية (HR-Created Leave Decisions):** طلبات الإجازة المُنشأة من شاشة الموارد البشرية كانت تُكتب بلا معرّف منشأة (طلبات البوابة الذاتية كانت قد أُصلحت سابقاً)، بينما الاعتماد والرفض والإلغاء تجلب الطلب بمعرّف المنشأة — فكان الطلب يعلق في حالة "قيد الانتظار" للأبد، وأيام الإجازة المعتمدة تدخل مسيّر الرواتب. أُصلح مصدر الكتابة ورُمِّمت السجلات القائمة.
  25. **ظهور تسويات الرواتب اليدوية في قسيمة الموظف (Payslip Adjustments Visibility):** تسويات بنود الراتب اليدوية كانت تُكتب بلا معرّف منشأة، فاختفت من قسيمة الراتب في بوابة الموظف فور تقييد استعلام البوابة بمعرّف المنشأة. أُصلح مصدر الكتابة ورُمِّمت السجلات القائمة.
  26. **قصر تعديل العهد على منشأتها (Custody Mutation Scoping):** تغيير حالة عهدة (مستردة/مفقودة/تالفة) كان يقرأ ويحدّث السجل بالمعرّف الأساسي وحده بلا أي شرط منشأة، وفرع "مفقودة/تالفة" يُنشئ بعدها استقطاعاً على راتب الموظف الذي وجده — أي أن مستخدماً في منشأة كان يستطيع شطب عهدة منشأة أخرى وقيد استقطاع عليها. صارت القراءة والتحديث مقيّدتين بالمنشأة.
  27. **التحقق من ملكية رحلة التوزيع قبل تسجيل تحصيل ميداني (Van Trip Ownership Check):** تسجيل تحصيل نقدي ميداني كان يأخذ رقم الرحلة من جسم الطلب مباشرة ويضيفه إلى كاش الرحلة بلا أي تحقق — بعكس تسجيل المرتجع وتصفية الرحلة اللذين يتحققان. صار يتحقق أولاً، وهو مهم لأن كاش الرحلة هو الرقم الذي تصالحه التصفية النهائية.
  28. **منح فترة الاشتراك مرة واحدة لكل دفعة (Subscription Grant Idempotency):** تأكيد الدفع الوارد من بوابات الاشتراك كان يمدّد الاشتراك ويسجّل الدفعة بلا أي فحص لمرجع المعاملة، وقراءة الاشتراك الحالي كانت تتم خارج المعاملة. وبما أن كل بوابة تعيد إرسال الإشعار إن لم تستلم استجابة ناجحة، وأن توقيع بعض البوابات تحقّق ثابت على جسم الطلب، فإن إشعاراً واحداً يُعاد إرساله كان يضيف فترة اشتراك جديدة في كل مرة. صار القرار في محرك مستقل: دفعة بلا مرجع صادر من البوابة تُرفض، ومرجع سبق تسجيله لا يفعل شيئاً، والفترة الجديدة تُبنى على نهاية الفترة الحالية إن كانت سارية فقط — وكل ذلك داخل معاملة واحدة تحت قفل صف المنشأة. يحرسه جناح `subscription-grant-idempotency.spec.ts`.
  29. **اكتمال تسجيل التجديد الإلكتروني (Online Renewal Completion):** كان سجل التدقيق الذي يُكتب بعد التجديد يمرّر معرّف مستخدم نصياً إلى عمود رقمي، فيفشل الإدراج **بعد** أن يكون التجديد قد رُحّل فعلاً — فترجع العملية بخطأ، وتعيد البوابة المحاولة، فيتضاعف المنح. صار سجل التدقيق يُكتب بفاعل نظام بلا مستخدم، وصارت العملية نفسها آمنة ضد التكرار، ويُبطَل كاش المنشأة فور المنح حتى لا يُرفض دخول عميل سدد للتو.
  30. **إيقاف لوحة المطوّرين ما لم يُضبط سر خاص بالتثبيت (Developer Panel Fail-Closed):** المسار الذي يمنح أي باقة وأي مجموعة ميزات كان يقبل كلمة مرور افتراضية مكتوبة داخل الكود المنشور، وكانت نسخة سطح المكتب تشحن القيمة نفسها لكل تثبيت — وفي وضع خادم الشبكة المحلية يستمع الخادم على كل الواجهات. صار: لا قيمة افتراضية إطلاقاً (السر غير المضبوط يعطّل اللوحة برسالة صريحة)، ونسخة سطح المكتب تولّد سراً مستقلاً لكل تثبيت وتحفظه في ملف الأسرار المحلي بصلاحيات مقيّدة، وفحص وضع التشغيل صار قائمة سماح لأوضاع سطح المكتب بدل استثناء وضع السحابة وحده.
  31. **منع كتابة ملفات التشخيص خارج مجلد التخزين (Diagnostics Upload Path Containment):** مسار رفع حزم التشخيص عام بالتصميم ليستخدمه عملاء سطح المكتب، وكان أحد حقول النموذج يدخل اسم الملف دون تنقية، فأمكن توجيه الكتابة خارج شجرة التخزين بملف يتحكم المرسل في محتواه ودون أي مصادقة. صار الحقل يمر بقائمة سماح للمحارف مع حد للطول، مع التحقق الإضافي من أن المسار النهائي يقع داخل مجلد العميل قبل الكتابة.
  32. **تأمين صفحتي محاكاة الدفع (Sandbox Checkout Output Encoding):** صفحتا المحاكاة تُبنيان كـHTML من داخل التطبيق، وكانت كل القيم القادمة من الرابط تُدرج فيهما دون ترميز، وكانت وجهة العودة تُدرج في رابط وفي سطر تحويل داخل سكربت — فرابط مُعد خصيصاً كان يشغّل كوداً في جلسة من يفتحه ويحوّله لأي موقع. صار كل شيء مُرمَّزاً، ووجهة العودة مقيّدة بمسار على نفس الموقع. يحرسه جناح `sandbox-checkout-render.spec.ts`.
  33. **إنهاء الجلسات القائمة عند إعادة تعيين كلمة مرور مالك المنشأة (Owner Password Reset Revocation):** إعادة التعيين من لوحة المنصة كانت تغيّر كلمة المرور وتترك كل الجلسات المفتوحة تعمل، رغم أن هذا الإجراء هو العلاج المعتاد عند الاشتباه في اختراق حساب. صارت كلمة المرور والجلسات تتغيّران معاً في معاملة واحدة.
  34. **حذف المنشأة كعملية واحدة لا تتجزأ (Atomic Tenant Deletion):** الحذف النهائي كان يمسح جداول المنشأة واحداً واحداً خارج أي معاملة، فأي تعثّر في المنتصف كان يترك المنشأة محذوفة جزئياً بلا إمكانية تراجع. صار الحذف كله في معاملة واحدة — إما أن تختفي المنشأة بالكامل أو لا يتغير شيء.
  35. **عزو إجراءات التصفّح كمالك لمن نفّذها فعلاً (Impersonation Attribution):** لما موظف المنصة يفتح نسخة عميل بخاصية "تصفّح كمالك"، كانت الجلسة تُفتح باسم مستخدم المالك ولا يُسجَّل غير بداية الزيارة ونهايتها — فكل إجراء بينهما (ترحيل قيد، اعتماد مخالصة، حذف بيانات) يظهر في سجل التدقيق منسوباً للعميل نفسه. صار كل صف في سجل التدقيق يحمل هويتين: الهوية التي جرى الإجراء تحتها، ومَن كان يقود الجلسة فعلاً — والقيمة تُشتق من صف الجلسة لا من الطلب. وشاشة تاريخ المنشأة في لوحة المنصة بتعرض المنتحِل صراحة.
  36. **سحب مفاتيح الموديولات عند تخفيض الباقة مع احترام التفعيل اليدوي (Plan Downgrade Switch Revocation):** مزامنة مفاتيح التشغيل كانت تفتح الموديولات ولا تغلقها أبداً، فبعد تخفيض الباقة تفضل عناصر القائمة ظاهرة للمستأجر ثم يقابله رفض صلاحية عند الضغط. (الوصول للـAPI نفسه كان محجوباً بشكل صحيح دائماً عبر فحص ميزات الباقة، فالمسألة ما كانتش تسريب ميزات مدفوعة.) صارت المزامنة تسجّل ما منحته، وتسحب عند التخفيض **ما منحته هي فقط** — وأي مفتاح فعّله المستأجر بنفسه ما بيتلمسش.
  37. **ترحيل قيد المستخلص صار ممكناً أصلاً، وعبر المحرك المحاسبي (Contracting IPC Journal Posting):** ترحيل القيد المحاسبي لأي مستخلص **فيه محتجزات** كان يفشل بالكامل: السطر الذي يقيّد المحتجز في سجل الضمانات كان يسمّي أعمدة غير موجودة في الجدول، فترفضه قاعدة البيانات وتسقط معاملة الترحيل كلها — والمحتجز بند قياسي في كل مستخلص إنشاءات، في مسار العميل ومسار مقاول الباطن معاً. وبعد إصلاحه، صار القيد يُرحَّل عبر المحرك المحاسبي الموحد بدل كتابته يدوياً، فصار خاضعاً لحارس توازن القيد ولفحص أقفال الفترات المحاسبية وللترقيم الآمن غير القابل للتضارب — وهي ثلاثة لم تكن مطبَّقة على هذا المسار إطلاقاً. **ملاحظة تشغيلية:** المستخلص الذي لا تتوازن سطوره صار **يُرفض بوضوح** بدل أن يُرحَّل قيداً مختلاً بصمت.

---


<!-- migrated:cap-078:end -->

<a id="cap-080"></a>
<!-- migrated:cap-080:start -->
## 55. مركز إدارة الهويات والوصول الموحد للعاملين والمناديب والموظفين (Unified Identity & Access Management - IAM Directory)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Clean Enterprise SaaS).
* **روابط وشاشات الوصول:** `/settings/users` (معلمات التبويب: `?tab=drivers` و `?tab=employees`)، `/hub` (زر الوصول السريع لإدارة الحسابات والوصول).
* **مسارات الكود الأساسية:**
  * **الفرونت إند (Frontend):**
    * `frontend/src/features/settings/components/UserManagementSection.tsx` (إدارة التبويبات الموحدة وشريط التنقل المتجاوب).
    * `frontend/src/features/settings/components/user-management/UnifiedAccessDirectoryPanel.tsx` (لوحة إدارة وصول المناديب ولوحة إدارة وصول موظفي الخدمة الذاتية والبصمة).
    * `frontend/src/features/portals-hub/pages/PortalsHubPage.tsx` (زر مباشر في ترويسة الـ Hub للانتقال لمركز إدارة الحسابات).
    * `frontend/src/features/hr/pages/EmployeeProfilePage.tsx` (زر ونافذة تعيين رمز الـ PIN لبوابة الموظف وبصمة الموبايل في بروفايل الموظف).
  * **الباك إند ومصادر البيانات الأساسية (Single Source of Truth):**
    * `backend/src/modules/delivery-reps/delivery-reps.service.ts` و `shared/api/delivery-reps.api.ts` (تعديل الـ PIN وتغيير الهاتف وتجميد وتفعيل حساب المندوب).
    * `backend/src/modules/hr/mobile-attendance.controller.ts` (`@Put('employees/:id/pin')`) و `frontend/src/features/hr/api/mobile-punch.api.ts` (`setEmployeePin`).
    * `backend/src/modules/hr/hr.service.ts` و `hr.controller.ts` (`@Patch('employees/:id/status')` لتغيير الحالة الذري، `@Put('employees/:id/credentials')` لتعديل الهاتف والـ PIN ذرياً، و `listEmployees` لإرجاع الهاتف و `pin_code`).
    * `backend/src/modules/users/users.service.ts` (`settingsApi.updateUser`).
* **الميزات والقدرات المفعلة:**
  1. **الربط المباشر بالكود المصدري الأصلي (Zero-Duplication Single Source of Truth):** الصفحة المجمعة لا تكرر أي كود أو جداول، بل تتصل مباشرة بالـ APIs ومفاتيح الكاش ومصادر البيانات الأصلية؛ فأي تعديل في هاتف أو PIN السائق أو الموظف في الصفحة المجمعة ينعكس فوراً في شاشة المناديب وشاشة الموظفين والعكس صحيح لحظياً.
  2. **التبويبات الموحدة في شاشة إدارة المستخدمين (`/settings/users`):**
     - **مستخدمو لوحة الإدارة (ERP Users):** إدارة أدوار النظام (كاشير، محاسب، مدير، سوبر أدمن)، الصلاحيات، الفروع، وكلمات المرور مع احترام حدود الباقة.
     - **مناديب التوصيل والفان (Drivers & Reps):** عرض طياري الدليفري وموزعي الفان، أرقام الهواتف، رموز الـ PIN السريعة، إيقاف وتفعيل الحساب فورياً، نسخ روابط البوابات (`/driver` و `/van-sales`)، وزر انتقال مباشر لملف المندوب الكامل.
     - **موظفو الخدمة الذاتية والبصمة (Staff):** عرض كافة موظفي المنشأة، أرقام الهواتف، رموز الدخول السريع للبصمة الذكية والبوابة، زر "تعديل الـ PIN والهاتف" المباشر، تبديل حالة الحساب (نشط / موقوف) عبر نقطة نهاية ذرية، ونسخ روابط `/portal` و `/punch` وزر انتقال للملف الوظيفي في HR.
  3. **تعديل الهاتف والـ PIN الذري لموظفي الخدمة الذاتية (Atomic Employee Credentials & Phone Update):** إضافة مسار مخصص `@Put('employees/:id/credentials')` ومودال متكامل يتيح إدخال أو تعديل رقم الهاتف المحمول والـ PIN للموظف مباشرة من شاشة الإدارة المجمعة، مع الترحيل التلقائي لجدول `hr_employee_contacts` كجهة اتصال أساسية (`is_primary: true`) وحفظ `pin_code` وتفعيل بصمة الموبايل، وعكس التعديل لحظياً في الجدول بدون الحاجة لإعادة تحميل الصفحة.
  4. **تبديل حالة الموظف المخصص (`@Patch('employees/:id/status')`):** إنشاء مسار مخصص ونظيف لتحديث حالة الموظف وتجميده أو تفعيله دون الحاجة لتمرير كائن الموظف بالكامل لتجنب أخطاء التحقق الصارم (`firstName required`).
  5. **إلزامية رقم الهاتف المحمول عند تسجيل موظف جديد (Mandatory Phone as ESS Login Identifier):** التأكيد الصارم على إلزامية رقم المحمول كمعرف فريد أساسي لتسجيل الدخول في بوابة الخدمة الذاتية (`/portal`) وبصمة الحضور الذكية بالـ GPS (`/punch`)، ودمجه في جدول الموظفين وجهات الاتصال تلقائياً.
  6. **زر الإدارة السريع في ترويسة مركز البوابات (`/hub`):** إضافة زر "إدارة الحسابات والوصول" في الشريط العلوي لدليل البوابات، لتمكين المسؤول من الوصول الفوري لتعديل بيانات أي سائق أو موظف يواجه مشكلة في تسجيل الدخول.
  7. **زر ونافذة تعيين الـ PIN في بروفايل الموظف في HR (`EmployeeProfilePage`):** تمكين مسؤولي شؤون العاملين من تعيين أو إعادة تعيين رمز الدخول السريع للموظف مباشرة من بطاقة التشغيل بالملف الشخصي.
  8. **تصميم مؤسسي نظيف وخالٍ تماماً من الإيموجيز (0 Emojis):** اعتماد كامل على أيقونات SVG القياسية من `@/shared/components/icons/AppIcons`، ألوان المنظومة المعتمدة (`#170e5e`، رمادي محايد، كروت بيضاء متجاوبة)، وتنسيق RTL احترافي.
  9. **دمج حقل الموبايل في صفحة تعديل الموظف وحل وتجميل نوافذ الـ Dialog:** إضافة حقل الموبايل الإجباري في نموذج تعديل الموظف مع جلبه من جهات الاتصال الأساسية للموظف تلقائياً وتحديثه في جدول `hr_employee_contacts`، وتصحيح خاصية `open` لنافذة الحوار (`DialogShell`) لفتح نافذة تعديل الـ PIN والهاتف فورياً للمناديب والموظفين عند النقر، وتطبيق نمط الحاوية الداخلية المؤسسية (`dialog-card`) مع هوامش تنفس وفيرة (`padding: 24px 28px`) وعرض متجاوب متزن يمنع اقتصاص النصوص والحروف تماماً.
  10. **اعتماد الاسم اللطيف والمختصر للمنشأة (Tenant Slug & Business Name Resolution):** استبدال المعرفات الطويلة المشفرة (UUID 36-char) باسم المنشأة اللطيف واسم العمل التجاري في شارة تسجيل الدخول (`/login`) بدلاً من عرض الـ UUID الطويل المنفر، مع دعم الباك إند (`session.service.ts`، `delivery-reps.service.ts`، `employee-portal.service.ts`، `mobile-attendance.service.ts`) لمطابقة كود المنشأة سواء تم إدخاله كـ `slug` قصير وفريد أو كـ `id` (UUID) بشفافية تامة ومطابقة تلقائية في قاعدة البيانات.
  11. **ضغط وتنسيق أعمدة جداول إدارة الوصول الموحدة (Compact Table Layout & Zero Overflow):** إعادة هندسة وتنسيق أعمدة جدول موظفي الخدمة الذاتية ومناديب التوصيل (`UnifiedAccessDirectoryPanel.tsx`)، تقليص هوامش الخلايا (`padding: 10px 10px`)، اختصار عناوين الأعمدة والروابط والبادجات، وتطبيق تمرير أفقي متجاوب (`overflowX: auto`)، مما وفّر أكثر من 300 بكسل وجعل عمود الإجراءات بالكامل وزر «الملف ↗» يظهر داخل إطار الكارت بأريحية تامة وبدون أي اقتصاص.
  12. **معمارية كلمات المرور المرنة وحظر الرموز التافهة للبوابات والمناديب وموظفي الخدمة الذاتية (Flexible Passcode & Trivial PIN Blacklist Architecture):**
      - **تحرير حقول الاعتماد وإلغاء قيد الـ 6 خانات:** رفع القيد الشكلي القديم في الواجهات الأمامية الذي كان يحصر الحقل في 6 أرقام فقط، ليصبح الحقل رسمياً "كلمة المرور / الرمز السري" يدعم كلمات مرور نصية حقيقية (حروف وأرقام ورموز) أو رموز PIN قوية ممتدة حتى 64 خانة، مشفرة بأمان كامل كـ `pin_hash` و `pin_salt`.
      - **محرك حظر الرموز التافهة والبديهية (`assertSecurePasscode` & `validatePasscode`):** رفض الرموز المكررة (`0000`, `1111`, `9999`)، والمتسلسلة (`1234`, `4321`, `123456`)، والأنماط المعجمية التافهة (`password`, `admin`)، والرموز المطابقة لآخر 4 أو 6 أرقام من هاتف المندوب/الموظف، في كل من الباك إند (`password-policy.ts`، `delivery-reps.service.ts`، `hr.service.ts`، `mobile-attendance.service.ts`) والفرونت إند لحظياً.
      - **تحديث شاشات الدخول وتجربة المستخدم:** تحديث شاشات تسجيل الدخول لبوابات المناديب (`DriverPortalLogin.tsx` و `VanSalesLogin.tsx`) وبوابات الموظفين (`EmployeePortalLogin.tsx` و `MobilePunchLoginScreen.tsx`) لتقبل كلمات المرور والرموز الممتدة بسلاسة، مع إضافة زر تبديل إظهار/إخفاء كلمة المرور (`EyeIcon` / `EyeOffIcon`) في شاشات الإدارة.


---


<!-- migrated:cap-080:end -->

<a id="cap-198"></a>
<!-- migrated:cap-198:start -->
## 167. استعادة كلمة المرور الذاتية لمالك المنشأة (Self-Service Password Reset)
* **حالة الوحدة / المعيار:** 🟢 مكتملة (23 سبتمبر 2026) — الثوابت PWR-1..PWR-6 في `ARCHITECTURE_INVARIANTS.md` §2.11، ومحروسة بـ`password-reset.spec.ts` و`ForgotPasswordPage.spec.tsx` و`ResetPasswordPage.spec.tsx` داخل `npm run guards`.
* **الفجوة التي أُغلقت:** لم يكن في النظام أي مسار لاستعادة كلمة المرور إطلاقاً. رابط «نسيت كلمة المرور؟» في شاشة الدخول كان `href="#"` معطَّلاً بـ`preventDefault`، ولا مسار واحد في الباك إند — أي أن مالك منشأة ينسى كلمته كان يحتاج تدخّلاً يدوياً على قاعدة الإنتاج.
* **ما يستطيعه المستخدم الآن:**
  1. من شاشة الدخول ← «نسيت كلمة المرور؟» ← `/forgot-password`، يُدخل البريد المسجَّل لمالك المنشأة (وكود المنشأة اختيارياً حين يملك نفس البريد أكثر من منشأة).
  2. تصله رسالة بالهوية البصرية للنظام (عربي/إنجليزي) فيها اسم المستخدم ورابط تعيين كلمة مرور جديدة، صالح **30 دقيقة** ويعمل **مرة واحدة**. لو كان البريد مرتبطاً بأكثر من منشأة، تحمل الرسالة رابطاً مستقلاً لكل منشأة باسمها.
  3. الرابط يفتح `/reset-password`، تتحقق الصفحة من الرمز قبل عرض النموذج، ثم يضبط كلمة المرور الجديدة (مع تأكيدها).
  4. بعد النجاح: **كل الجلسات المفتوحة على هذا الحساب على كل الأجهزة تُنهى**، ويستطيع الدخول فوراً بالكلمة الجديدة.
* **قرارات النطاق:**
  - البريد مخزَّن على المنشأة (`tenants.owner_email`) لا على المستخدم، فالاستعادة بالبريد متاحة **لمالك المنشأة** (`admin` / `super_admin`) كما أن الدخول بالبريد متاح له وحده. بقية المستخدمين يعيد لهم مدير المنشأة كلمة المرور من شاشة المستخدمين، كما هو الحال اليوم.
  - الرابط مخفي في واجهة الديسكتوب (الإلكترون) لأن الاستعادة بالبريد مفهوم سحابي، بلا أي منطق ديسكتوب داخل مسارات المصادقة السحابية.
* **الأمان (تفصيله في §2.11):** الرمز لا يُخزَّن (تُخزَّن تجزئته فقط) · الرد واحد لبريد موجود وغير موجود فلا تُحصَر قائمة عملائنا · استهلاك واحد تحت `FOR UPDATE` · الرمز في الـfragment فلا يدخل سجلات البروكسي · حدود محاولات بعنوان العميل الحقيقي · صفّا تدقيق `AUTH_PASSWORD_RESET_REQUESTED` و`AUTH_PASSWORD_RESET_COMPLETED`.
* **الملفات:**
  - `backend/src/core/auth/utils/password-reset-token.ts` · `backend/src/modules/sessions/password-reset.service.ts` · `backend/src/modules/sessions/password-reset-mail.service.ts` · `backend/src/common/mail/platform-mail.service.ts` · `backend/src/modules/sessions/dto/password-reset.dto.ts` · `backend/src/modules/sessions/sessions.controller.ts`
  - هجرة `2040000000141_password_reset_tokens`
  - `frontend/src/features/auth/pages/ForgotPasswordPage.tsx` · `ResetPasswordPage.tsx` · `components/AuthScreenShell.tsx` · `hooks/useForgotPasswordForm.ts` · `hooks/useResetPasswordForm.ts`
* **التحقق:** الهجرة جُرِّبت `up → down → up` على قاعدة تطوير حقيقية، والمسار جُرِّب حياً من طرف لطرف (طلب ⇒ رمز مُصدَر · بريد مجهول ⇒ نفس الرد بلا رمز · تحقق · تأكيد ⇒ تغيير كلمة المرور وحذف الجلسات · إعادة استخدام الرمز ⇒ مرفوضة · الدخول بالكلمة الجديدة ⇒ ينجح). `npm run guards` أخضر بالكامل.
* **إعدادات البيئة:** `PASSWORD_RESET_TOKEN_TTL_MINUTES` (افتراضي 30، أقصى 120) · يعتمد على `APP_PUBLIC_URL` لبناء الرابط وعلى إعدادات `SMTP_*` / `MAIL_*` القائمة نفسها التي يستخدمها بريد النسخة التجريبية.

---


<!-- migrated:cap-198:end -->

<a id="cap-200"></a>
<!-- migrated:cap-200:start -->
## 169. المصادقة الثنائية — TOTP (Two-Factor Authentication)
* **حالة الوحدة / المعيار:** 🟢 مكتملة (23 سبتمبر 2026) — الثوابت MFA-1..MFA-6 في `ARCHITECTURE_INVARIANTS.md` §2.12، محروسة بـ`totp-mfa.spec.ts` + `session-auth.spec.ts` (MFA-1) + `LoginPageMfa.spec.tsx` داخل `npm run guards`.
* **الفجوة التي أُغلقت:** النظام كان يعتمد على كلمة المرور وحدها لتسجيل الدخول. سرقة كلمة المرور (تسريب، تخمين، إعادة استخدام عبر مواقع) كانت تكفي للدخول الكامل بما فيه حساب المنصة المركزية (`super_admin`). لا يوجد عامل ثانٍ يحمي الحساب حتى لو سُرقت كلمة المرور.
* **ما يستطيعه المستخدم الآن:**
  - تفعيل المصادقة الثنائية من **صفحة الحساب** (كارت مخصّص) عبر ربط تطبيق مصادقة (Google Authenticator / Authy / 1Password / أي تطبيق TOTP).
  - عند تسجيل الدخول بكلمة المرور، النظام يطلب رمز التحقق من التطبيق (6 أرقام، متجدد كل 30 ثانية) **قبل إنشاء الجلسة**.
  - رموز استرداد (10 رموز) تُعرض مرة واحدة عند التفعيل، تُستخدم عند فقدان الهاتف.
  - تجديد رموز الاسترداد من صفحة الحساب (يحتاج رمز TOTP صالح).
  - إيقاف المصادقة الثنائية (يحتاج كلمة المرور الحالية + رمز صالح معاً — جلسة مسروقة وحدها لا تكفي).
* **قرارات النطاق:**
  - **بلا حزمة خارجية:** محرك TOTP مكتوب يدوياً ومُتحقَّق بمتجهات RFC 6238 الرسمية. أقل سطح هجوم في مسار المصادقة.
  - **بلا QR افتراضياً:** رابط `otpauth://` يفتح تطبيق المصادقة مباشرة على الهاتف + السر معروض في مجموعات للإدخال اليدوي. إضافة حزمة QR متاحة بقرار المالك.
  - **الفرض الإجباري مقفول:** `MFA_REQUIRED_FOR_PLATFORM=false` افتراضياً. فرضه فوراً يقفل المالك خارج النظام قبل تسجيل التطبيق. يُفعَّل يدوياً بعد ربط الحساب.
* **الأمان:**
  - السر مشفَّر AES-256-GCM بمفتاح في البيئة (`MFA_ENCRYPTION_KEY` أو `SESSION_SECRET`) — لا مفتاح افتراضي في السحابة (فشل مغلق 500).
  - كلمة المرور الصحيحة لحساب مفعّل لا تُنشئ جلسة — تحدٍّ HMAC موقَّع عمره 5 دقائق فقط.
  - مقارنة الرمز بـ`timingSafeEqual` (ثابتة الزمن) — لا `===`.
  - منع إعادة استعمال الرمز عبر `last_used_step`.
  - رموز الاسترداد مخزَّنة مجزَّأة SHA-256 ولا مسار يعيدها بعد لحظة العرض الأولى.
* **الملفات:**
  - `backend/src/core/auth/utils/totp.ts` — محرك TOTP (RFC 6238)
  - `backend/src/core/auth/utils/mfa-secret-cipher.ts` — تشفير السر + رموز الاسترداد
  - `backend/src/modules/sessions/mfa.service.ts` — خدمة التفعيل/الإيقاف/التجديد
  - `backend/src/modules/sessions/dto/mfa.dto.ts` — عقود البيانات
  - `backend/src/modules/sessions/sessions.controller.ts` — المسارات (`mfa/status`, `mfa/setup`, `mfa/confirm`, `mfa/disable`, `mfa/recovery-codes`, `login/mfa`)
  - `backend/src/core/auth/services/session.service.ts` — بوابة الدخول (`hasConfirmedMfa` → `completeMfaLogin`)
  - `backend/src/database/migrations/2040000000142_user_mfa.ts` — الهجرة
  - `frontend/src/shared/hooks/useTwoFactor.ts` — هوك الواجهة
  - `frontend/src/shared/components/TwoFactorCard.tsx` — كارت التفعيل في صفحة الحساب
  - `frontend/src/features/auth/pages/LoginPage.tsx` — خطوة الرمز في شاشة الدخول
* **التحقق:**
  - `backend/test/critical/totp-mfa.spec.ts` — 7 جنايح: Base32، متجهات RFC 6238، نافذة القبول، توليد الأسرار، الرابط، التشفير/فك التشفير، رموز الاسترداد.
  - `backend/test/critical/session-auth.spec.ts` (MFA-1) — كلمة المرور الصحيحة لحساب مفعّل لا تُنشئ جلسة.
  - `frontend LoginPageMfa.spec.tsx` — 6 اختبارات واجهة لخطوة الرمز.
  - حُرّاس الواجهة الكاملة: 63 ملف، 288 اختبار، كلها خضراء.
  - حُرّاس الباك إند: كلها خضراء.
  - حُرّاس المعمارية: 9 حُرّاس، كلها خضراء.
* **إعدادات البيئة:**
  - `MFA_ENCRYPTION_KEY` (اختياري) — مفتاح تشفير مخصّص لأسرار TOTP. إن لم يُحدَّد يُشتق من `SESSION_SECRET`.
  - `MFA_REQUIRED_FOR_PLATFORM` (اختياري، `false` افتراضياً) — فرض المصادقة الثنائية على حسابات المنصة المركزية.
  - `MFA_ISSUER_NAME` (اختياري، `Z Systems Pro` افتراضياً) — اسم المُصدِر في تطبيق المصادقة.


<!-- migrated:cap-200:end -->

## Prompt 2 security closure (2026-12-22)

- Tenant guard scopes only on guaranteed tenant_id equality to the session tenant (structured + raw UNION/subquery/INSERT-SELECT); owned-ids assertion compares sets. Evidence: `backend/test/critical/prompt2-tenant-guard-value.spec.ts`.
- Backup/transfer: tenant-folder uploads/logs isolation, streaming export, decompression caps, sub-platform credential preservation, protected archive/activation setting keys, unsigned legacy activation closed, soft-reference and sequence-poisoning gates. Evidence: `backend/test/critical/prompt2-backup-transfer-isolation.spec.ts`.
- Subscriptions: catalog-only billing durations (1/12), persisted Paymob payment orders matched exactly on webhook (order.data never trusted), developer update-plan session + secret >=16 + lockout. Migration `2040000000373_prompt2_payment_orders_release_sha`. Evidence: `backend/test/critical/prompt2-subscriptions-paymob-developer.spec.ts`.
- Offline releases: registry-only approved-channel URL + SHA-256 pin at create/promote/apply and in both PowerShell appliers. Evidence: `backend/test/critical/prompt2-offline-releases-registry.spec.ts`.
- Limitation: legacy offline releases without a SHA-256 pin stay non-applyable until an operator provisions URL + digest; legacy unsigned activation records require re-activation with a signed code.
