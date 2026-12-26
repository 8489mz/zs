# قدرات الأنشطة وأهلية الشاشات والمسارات

[فهرس النظام](SYSTEM_CAPABILITIES.md) · [الخريطة المعمارية](SYSTEM_BLUEPRINT.md) · [قواعد التوثيق](docs/capabilities/README.md)

## النطاق وملكية التوثيق

هذا الملف يملك قاعدة **أي نشاط يرى أي شاشة ويستدعي أي مسار**. تفاصيل كل قطاع في ملفه: [المطاعم](RESTAURANT_CAPABILITIES.md) · [الصيدليات](PHARMACY_CAPABILITIES.md) · [الصيانة](MAINTENANCE_CAPABILITIES.md) · [التوزيع والفان](VANS_CAPABILITIES.md) · [التصنيع](MANUFACTURING_CAPABILITIES.md) · [الاستيراد](IMPORT_CAPABILITIES.md) · [المقاولات](CONTRACTING_CAPABILITIES.md) · [الشحن الدولي](FREIGHT_CAPABILITIES.md) · [الإعدادات والباقات](SETTINGS_CAPABILITIES.md).

الخادم هو المرجع الوحيد للأهلية والصلاحيات. الواجهة تعكس قرار الخادم ولا توسعه.

## الأنشطة وميزاتها الافتراضية

المصدر: `backend/src/core/tenant/industry-profiles.ts`. الميزة الافتراضية لا تمنح موديولاً مدفوعاً وحدها؛ الباقة تحكم أولاً.

| النشاط | المفتاح | ميزات مميزة له |
|---|---|---|
| المقاولات | `contracting` | `contracting` |
| الشحن البحري | `maritime_freight` | `maritime_freight` |
| التجزئة العامة | `retail_general` | `pos`, `deliveryReps` |
| السوبرماركت | `supermarket` | `pos`, `inventory` |
| الصيدليات | `pharmacy` | `pharmacy`, `pos` |
| المطاعم | `restaurant` | `restaurant`, `pos` |
| التصنيع | `manufacturing` | `manufacturing` (بدون `pos`) |
| الصيانة | `maintenance` | `maintenance`, `services`, `pos` |
| الاستيراد | `import_export` | `import` |
| قطع الغيار | `auto_parts` | `pos` |
| الملابس | `clothing` | `clothing`, `pos` |
| الأجهزة والتقسيط | `appliances_installments` | `installments`, `pos` |
| العطارة | `spices` | `pos` |
| العطور | `perfumes` | `pos` |
| الجملة والفان | `wholesale_van` | `vanSales`, `inventory`, `purchases`, `pricing` |
| المخازن | `warehousing` | `inventory`, `purchases`, `treasury`, `reports` |
| الخدمات | `services` | `services`, `accounting`, `reports` |
| التجارة الإلكترونية | `ecommerce` | `storefront`, `pos`, `inventory` |

## طبقات الخادم بالترتيب

1. المصادقة: `SessionAuthGuard`.
2. `PermissionsGuard`: الميزة أولاً (`@RequireFeature`، وقرار الدالة يغلب قرار المتحكم)، ثم `@RequireAdditionalFeature` إن وُجدت (ميزة ثانية فوق ميزة المتحكم، مثل تحليلات المنيو وإعداد خيارات الأصناف للمطاعم)، ثم `@RequirePermissions` (كلها) أو `@RequireAnyPermission` (إحداها). مدير المنصة داخل شركة المنصة وحده يتجاوزها.
3. `PlanFeatureService.hasFeature` بالترتيب: استثناءات الشركة (`featureOverrides`) ← الميزات الإضافية ← لا باقة يعني لا ميزة ← حواجز القطاع ← ميزات الباقة ← الأساسيات التشغيلية.
4. فحوص الخدمة لما هو أضيق من ميزة، مثل روابط الطاولات وفاتورة الطاولة (أنشطة طلب الطاولة فقط).
5. كل استعلام مقيد بـ`tenant_id`.

## طبقات الواجهة بالترتيب

1. `session.service.ts` يبني `tenant.features` من الباقة والنشاط والاستثناءات.
2. `frontend/src/app/router/access.ts`: صلاحية المسار، وتنطبق على الروابط في القوائم؛ و`route-feature-map.ts` ميزة النشاط الذي يملك الشاشة، و`route-server-features.ts` الميزة الثانية التي يطلبها الخادم لبياناتها. المسارات ذات المعاملات تطابق بنمطها.
3. `shared/verticals/vertical-scope/is-route-allowed-in-vertical.ts`: حجب شاشات القطاعات الأخرى.
4. مفاتيح تشغيل الموديولات في الإعدادات تخفي ولا تمنح أهلية.

## إضافة شاشة أو مسار بأمان

1. ضع على المتحكم `@RequireFeature` وصلاحية صريحة؛ وإن كان المسار يخص قطاعاً واحداً داخل متحكم مشترك فضع `@RequireAdditionalFeature` أو فحصاً في الخدمة.
2. أضف المسار إلى `appRoutes` مع ميزة وصلاحية صريحتين مطابقتين للخادم.
3. أضف سطره في `frontend/src/app/router/server-parity/route-server-table.ts`.
4. للدالة القطاعية في متحكم مشترك أضف سطراً في `backend/test/critical/helpers/vertical-handler-census.ts`.
5. شغّل الحراس أدناه ثم `npm run maps:update`.

## الحراس وما يثبّته كل منها

| القاعدة | الحارس |
|---|---|
| كل شاشة لها قرار، وقرارها يطابق معالج الخادم؛ الفروق في قائمة دقيقة تتقلص فقط | `frontend/src/app/router/route-server-parity.spec.ts` |
| لكل نشاط وباقة: أي المتحكمات القطاعية يقبلها الخادم، وأن الواجهة تتفق معه | `backend/test/critical/vertical-activity-matrix.spec.ts` و`frontend/src/app/router/vertical-activity-parity.spec.ts` |
| الدوال القطاعية داخل المتحكمات المشتركة وبوابة كل منها | `backend/test/critical/vertical-handler-census.spec.ts` |
| كل ميزة مستخدمة لها استحقاق في الباقات | `backend/test/critical/saas-entitlement-coverage.spec.ts` |
| كل متحكم ومسار محمي بصلاحية | `controller-permissions-coverage.spec.ts` و`route-permission-guard.spec.ts` |
| النشاط لا يُستنتج من مفتاح موديول | `vertical-activity-not-module.spec.ts` |

عند تغيير أهلية الخادم عمداً، أعد توليد العقد المشترك ثم راجع الفرق:

```bash
cd backend && UPDATE_ACTIVITY_CONTRACT=1 npx ts-node --transpile-only test/critical/vertical-activity-matrix.spec.ts
```

## التحديثات الحالية

عند تعديل قدرة، حدّث وصفها في مكانها مع مصادر الكود والاختبارات ونتائجها وتاريخ التحقق.
