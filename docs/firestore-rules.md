# قواعد Firestore المقترحة — Dental Zone

> **حالة الملف:** اقتراح للمراجعة. **مش القواعد المنشورة.** القواعد الفعلية بتتعدل من Firebase Console ← Firestore Database ← Rules، ومفيش نسخة منها في الريبو.
> راجعها وجرّبها في Rules Playground أو مشروع تجريبي الأول، وبعد ما تلصقها في الكونزول حدّث الملف ده بالنسخة المنشورة.

## شكل البيانات اللي التطبيق بيستخدمه

- `clinics/{clinicCode}` — مستند العيادة: `ownerUid` · `createdAt` · علامات الترحيل.
- `clinics/{clinicCode}/members/{uid}` — عضوية الموظف وصلاحياته وحالة الاعتماد (`approved`).
- `clinics/{clinicCode}/kv/*` — البيانات القديمة (وضع kv).
- `clinics/{clinicCode}/labs/*` وجواها `work` · `payments` · `invoices` · `files`.
- `clinics/{clinicCode}/services/*` · `priceHistory/*` — الخدمات والأسعار.
- `platformRegistry/{clinicCode}` — سجل العيادات اللي شاشة المشرف بتقراه.

## القاعدة المقترحة

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    function isSignedIn() {
      return request.auth != null;
    }

    // عضو مسجّل في العيادة (مستند العضوية موجود)
    function isMember(cid) {
      return isSignedIn()
        && exists(/databases/$(database)/documents/clinics/$(cid)/members/$(request.auth.uid));
    }

    // مالك العيادة (اللي أنشأها)
    function isOwner(cid) {
      return isSignedIn()
        && exists(/databases/$(database)/documents/clinics/$(cid))
        && get(/databases/$(database)/documents/clinics/$(cid)).data.ownerUid == request.auth.uid;
    }

    // سجل العيادات لشاشة المشرف بس
    match /platformRegistry/{cid} {
      allow read, write: if isSignedIn()
        && request.auth.token.email == 'ahmed.abdallah.said1991@gmail.com';
    }

    match /clinics/{cid} {
      // التطبيق بيسأل «اسم العيادة مستخدم؟» قبل ما ينشئ عيادة
      allow get: if isSignedIn();

      // إنشاء عيادة جديدة: اللي بيعملها بيبقى مالكها
      allow create: if isSignedIn()
        && !exists(/databases/$(database)/documents/clinics/$(cid))
        && request.resource.data.ownerUid == request.auth.uid;

      allow update, delete: if isOwner(cid);

      match /{document=**} {
        // أعضاء العيادة، أو مالكها (المالك بيكتب مستند عضويته وقت الإنشاء قبل ما العضوية تتعمل)
        allow read, write: if isMember(cid) || isOwner(cid);
      }
    }
  }
}
```

## تحذيرين قبل اللصق

1. **مسار التسجيل بيكتب مستند العيادة قبل مستند العضو.** لو القاعدة اتكتبت `isMember(cid)` بس، إنشاء أي عيادة جديدة هيفشل بـ `permission-denied`. عشان كده فيه `isOwner(cid)` معاها، و`allow create` منفصلة.
2. **جرّبها في Rules Playground أو مشروع تجريبي قبل النشر.** غلطة في القواعد بتقفل التطبيق على كل العيادات في نفس اللحظة، ومفيش تراجع تلقائي.

## حاجات القاعدة دي مش بتمنعها

- **صلاحيات الأدوار جوه العيادة** (مدير / دكتور / موظف): دي بتتنفذ في الفرونت بس (`applyRolePermissions`)، مش في القواعد. أي عضو في العيادة بيقدر تقنيًا يقرا ويكتب كل مستندات عيادته. لو عايز فصل حقيقي بين الأدوار، محتاج تعديل في شكل البيانات (مستند صلاحيات لكل دور) وقواعد تقراه.
- **اعتماد الحسابات (`approved: pending`)**: القاعدة بتتحقق من وجود العضوية مش من حالة الاعتماد. لو عايز الكتابة تتقفل على الأعضاء غير المعتمدين، ضيف شرط على `members/{uid}.approved`.

## اللي اتأكد منه فعليًا (٢٥ ديسمبر ٢٠٢٥)

- أي قراءة من غير تسجيل دخول على `clinics` و`platformRegistry` بترجع `403` — يعني مفيش فتح للعامة.
- **عزل عيادة عن عيادة مش متأكد منه**: مراجعته محتاجة كونزول Firebase (حساب أحمد) أو حساب جوه التطبيق، والاتنين مش متاحين من غير ما نعمل حساب على الداتا الحقيقية.
