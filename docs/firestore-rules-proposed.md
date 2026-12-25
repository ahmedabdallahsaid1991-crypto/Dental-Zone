# قواعد Firestore — مقترح تعديل واحد بس (الاعتماد قبل قراءة بيانات المرضى والحركات)

> **حالة الملف:** ✅ **اتنشر في الكونسول يوم ٢٦ ديسمبر ٢٠٢٦.** النص المنشور هو اللي في `docs/firestore-rules.md` (نفس التعديل ده). الملف ده بيفضل كسجل للفرق والسبب.
> التعديل ده بيقفل ثغرة واحدة بس: العضو اللي لسه `approved: 'pending'` كان بيقدر يقرا مرضى وحركات وخدمات (عن طريق `isFin` و`labReadOk`) ويكتب حاجات كتير، لأن `isMember()` بتتحقق من وجود العضوية مش من الاعتماد. باقي القواعد زي ما هي بالحرف.

## الفرق بالظبط — ٥ أسطر

**١) سطر جديد + دالتين جداد بعد `function approval(c)` (حوالي سطر ١٩):**

```
    function approval(c) { return me(c).get('approved', 'approved'); }
+   // (مقترح) العضو «الفعال»: معتمد، أو مالك العيادة نفسه (عضوية المالك بتتعمل pending وقت التسجيل)
+   function isClinicOwner(c) { return signedIn() && get(clinicPath(c)).data.ownerUid == request.auth.uid; }
+   function activeMember(c) { return isMember(c) && (approval(c) == 'approved' || isClinicOwner(c)); }
```

**٢) أربع دوال أدوار: `isMember(c)` → `activeMember(c)` (باقي السطر زي ما هو):**

| السطر | قبل | بعد |
|---|---|---|
| `isMgr` | `isMember(c) && role(c) == 'manager'` | `activeMember(c) && role(c) == 'manager'` |
| `isStaffRole` | `isMember(c) && role(c) in ['doctor','reception']` | `activeMember(c) && role(c) in ['doctor','reception']` |
| `isStockRole` | `isMember(c) && role(c) in ['inventory','purchasing']` | `activeMember(c) && role(c) in ['inventory','purchasing']` |
| `isLabUser` | `isMember(c) && role(c) == 'lab'` | `activeMember(c) && role(c) == 'lab'` |

**مفيش أي سطر تاني بيتغير.** `isMgrOk` و`isFin` و`entryCreateOk` و`labReadOk` وكل قواعد المجموعات بتفضل زي ما هي، وبيرثوا الشرط الجديد تلقائيًا.

## إيه اللي بيتقفل بعد التعديل

- دكتور/ريسبشن `pending`: مايقدرش يقرا `entries` · `patients` · `expenses` · `plans` · `services` · `visits` (كلها بتمر بـ`isFin`) ولا يكتب فيها.
- مدير `pending`: مايقدرش يمسح/يضيف خدمات أو معامل أو فواتير (السطور اللي بتستخدم `isMgr` من غير «Ok»).
- يوزر معمل `pending`: مايشوفش شغل المعمل (`ownLab` بقت جوه `isLabUser`).
- مخزون `pending`: مايشوفش المخزون.

## إيه اللي بيفضل شغال زي ما هو

- **مالك العيادة الجديد**: عضويته بتتعمل `pending` بالقواعد نفسها (السطر اللي بيسمح له يعمل مستند عضويته)، فاستثنيناه بـ`isClinicOwner` — يعني العيادة الجديدة بتشتغل من أول لحظة ومش مستنية موافقة حد.
- **المشرف** (إيميل أحمد): كل صلاحياته زي ما هي.
- **الأدوار مش بتتغير**: أي حد لسه بيقدر يشوف عضويته هو، ويشوف مستند العيادة (الاسم والأكواد) — بس مش بيانات المرضى والفلوس.

## ملاحظات قبل النشر

- التعديل بيزوّد قراءة مستند واحد لكل تقييم (`get(clinicPath(c))` جوه `isClinicOwner`) — فايربيز بيحسب القراءات المتكررة لنفس المستند مرة واحدة في الطلب، فمش متوقع مشكلة في حد الـ١٠ قراءات.
- جرّبه في Rules Playground بحساب pending قبل النشر.
- بعد النشر: انقل النص المنشور لـ`docs/firestore-rules.md` وامسح الملف ده.

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {


    // ===== مساعدات =====
    function signedIn() { return request.auth != null; }
    function isSupervisor() {
      return signedIn() && request.auth.token.email == 'ahmed.abdallah.said1991@gmail.com';
    }
    function clinicPath(c) { return /databases/$(database)/documents/clinics/$(c); }
    function memberPath(c, uid) { return /databases/$(database)/documents/clinics/$(c)/members/$(uid); }
    function legacyUsersPath(c) { return /databases/$(database)/documents/clinics/$(c)/kv/$('dz-' + c + '-users'); }


    function isMember(c) { return signedIn() && exists(memberPath(c, request.auth.uid)); }
    function me(c) { return get(memberPath(c, request.auth.uid)).data; }
    function role(c) { return me(c).role; }
    function approval(c) { return me(c).get('approved', 'approved'); }
    // (مقترح) العضو «الفعال»: معتمد، أو مالك العيادة نفسه (عضوية المالك بتتعمل pending وقت التسجيل)
    function isClinicOwner(c) { return signedIn() && get(clinicPath(c)).data.ownerUid == request.auth.uid; }
    function activeMember(c) { return isMember(c) && (approval(c) == 'approved' || isClinicOwner(c)); }


    function isMgr(c)   { return activeMember(c) && role(c) == 'manager'; }
    function isMgrOk(c) { return isMgr(c) && approval(c) == 'approved'; }
    function isStaffRole(c) { return activeMember(c) && role(c) in ['doctor', 'reception']; }
    function isStockRole(c) { return activeMember(c) && role(c) in ['inventory', 'purchasing']; }
    function isLabUser(c) { return activeMember(c) && role(c) == 'lab'; }
    function ownLab(c, labId) { return isLabUser(c) && me(c).get('labId', '') == labId; }


    function isFin(c) { return isMgrOk(c) || isStaffRole(c); }
    function linkedDoc(c) { return me(c).get('linkedDoctor', ''); }
    function doctorOwns(c, doctorName) { return isMember(c) && role(c) == 'doctor' && linkedDoc(c) != '' && linkedDoc(c) == doctorName; }
    function entryCreateOk(c) {
      return isMgrOk(c)
        || (isMember(c) && role(c) == 'reception')
        || (isMember(c) && role(c) == 'doctor' && (linkedDoc(c) == '' || request.resource.data.doctor == linkedDoc(c)));
    }
    function docsMigrated(c) { return get(clinicPath(c)).data.get('docsMigrated', false) == true; }
    function servicesDocs(c) { return get(clinicPath(c)).data.get('servicesDocs', false) == true; }
    function isDocBlobKey(k) { return k.matches('.*-(entries|patients|expenses|inventoryItems|inventoryTx|treatmentPlans|notifications|audit|priceHistory|visits)(__chunk_[0-9]+)?'); }


    // ===== مفاتيح kv حسب الاسم =====
    function isInventoryKey(k) { return k.matches('.*-(inventoryItems|inventoryTx)(__chunk_[0-9]+)?'); }
    function isMgrOnlyKey(k)   { return k.matches('.*-(users|labs|priceHistory)(__chunk_[0-9]+)?'); }
    function isSetupKey(k)     { return k.matches('.*-(doctors|services|settings)(__chunk_[0-9]+)?'); }
    function isStaffWriteBlocked(k) { return k.matches('.*-(doctors|services|settings|adjustments|users|labs|priceHistory)(__chunk_[0-9]+)?'); }


    // ===== جذر العيادة =====
    match /clinics/{c} {
      allow read: if isMember(c) || isSupervisor();
      allow create: if signedIn()
                    && request.resource.data.ownerUid == request.auth.uid
                    && (!exists(legacyUsersPath(c)) || isSupervisor());
      allow update: if (isMgrOk(c) || isSupervisor())
                    && request.resource.data.ownerUid == resource.data.ownerUid;
    }


    // ===== الأعضاء =====
    match /clinics/{c}/members/{uid} {
      allow read: if signedIn() && (request.auth.uid == uid || isMgr(c) || isSupervisor());


      allow create: if isSupervisor()
        || (isMgrOk(c)
            && (request.resource.data.role != 'manager'
                || request.resource.data.get('approved', 'approved') == approval(c)))
        || (uid == request.auth.uid
            && get(clinicPath(c)).data.ownerUid == request.auth.uid
            && !exists(memberPath(c, uid))
            && request.resource.data.role == 'manager'
            && request.resource.data.get('approved', 'x') == 'pending');


      allow update: if isSupervisor()
        || (isMgrOk(c)
            && request.resource.data.get('approved', 'approved') == resource.data.get('approved', 'approved'));


      allow delete: if isSupervisor() || (isMgrOk(c) && uid != request.auth.uid);
    }


    // ===== بيانات العيادة (kv) =====
    match /clinics/{c}/kv/{key} {
      allow read: if isMember(c) && (
           isMgrOk(c)
        || (isMgr(c) && isSetupKey(key))
        || (isStaffRole(c) && !isMgrOnlyKey(key) && !isInventoryKey(key))
        || (isStockRole(c) && (isInventoryKey(key) || isSetupKey(key)))
      );
      allow write: if isMember(c) && !(isDocBlobKey(key) && docsMigrated(c)) && !(key.matches('.*-services(__chunk_[0-9]+)?') && servicesDocs(c)) && (
           isMgrOk(c)
        || (isMgr(c) && isSetupKey(key))
        || (isStaffRole(c) && !isStaffWriteBlocked(key) && !isInventoryKey(key))
        || (isStockRole(c) && isInventoryKey(key))
      );
    }


    // ===== بيانات العيادة كمستندات منفصلة =====
    match /clinics/{c}/entries/{id} {
      allow read: if isFin(c);
      allow create: if entryCreateOk(c);
      allow update: if isMgrOk(c)
        || (doctorOwns(c, resource.data.doctor) && request.resource.data.doctor == resource.data.doctor);
      allow delete: if isMgrOk(c) || doctorOwns(c, resource.data.doctor);
    }
    match /clinics/{c}/patients/{id} {
      allow read: if isFin(c);
      allow create, update: if isFin(c);
      allow delete: if isMgrOk(c);
    }
    match /clinics/{c}/expenses/{id} {
      allow read: if isFin(c);
      allow create: if isMgrOk(c) || (isMember(c) && role(c) == 'reception');
      allow update, delete: if isMgrOk(c);
    }
    match /clinics/{c}/plans/{id} {
      allow read, write: if isFin(c);
    }
    match /clinics/{c}/invItems/{id} {
      allow read, write: if isMgrOk(c) || isStockRole(c);
    }
    match /clinics/{c}/invTx/{id} {
      allow read, write: if isMgrOk(c) || isStockRole(c);
    }
    match /clinics/{c}/notifications/{id} {
      allow read: if isMgrOk(c);
      allow create: if isMgrOk(c) || isStaffRole(c) || isStockRole(c);
      allow update, delete: if isMgrOk(c);
    }
    match /clinics/{c}/audit/{id} {
      allow read: if isMgrOk(c);
      allow create: if isMgrOk(c) || isStaffRole(c) || isStockRole(c);
      allow delete: if isMgrOk(c);
    }


    // ===== الخدمات =====
    match /clinics/{c}/services/{id} {
      allow read: if isFin(c) || isMgr(c);
      allow create, delete: if isMgr(c);
      allow update: if isMgr(c) && (
        request.resource.data.price == resource.data.price
        || (isMgrOk(c)
            && request.resource.data.get('lastPriceChangeId', '') != resource.data.get('lastPriceChangeId', '')
            && getAfter(/databases/$(database)/documents/clinics/$(c)/priceHistory/$(request.resource.data.lastPriceChangeId)).data.refId == id
            && getAfter(/databases/$(database)/documents/clinics/$(c)/priceHistory/$(request.resource.data.lastPriceChangeId)).data.newPrice == request.resource.data.price
            && getAfter(/databases/$(database)/documents/clinics/$(c)/priceHistory/$(request.resource.data.lastPriceChangeId)).data.oldPrice == resource.data.price
            && getAfter(/databases/$(database)/documents/clinics/$(c)/priceHistory/$(request.resource.data.lastPriceChangeId)).data.byUid == request.auth.uid));
    }


    // ===== الزيارات =====
    match /clinics/{c}/visits/{id} {
      allow read: if isFin(c);
      allow create: if isFin(c) && request.resource.data.createdByUid == request.auth.uid;
      allow update, delete: if isMgrOk(c) || (isStaffRole(c) && resource.data.createdByUid == request.auth.uid);
    }


    // ===== سجل تغييرات الأسعار =====
    match /clinics/{c}/priceHistory/{id} {
      allow read: if isMgrOk(c);
      allow create: if isMgrOk(c) && request.resource.data.byUid == request.auth.uid;
    }


    // ===== المعامل =====
    function labWorkShapeOk(labId) {
      let d = request.resource.data;
      return d.keys().hasOnly(['id','labId','date','patient','doctor','itemId','itemName','qty','notes','status','statusAt','statusBy','approval','unitPrice','discPct','total','createdBy','createdAt','expectedDelivery'])
        && d.labId == labId
        && d.approval == 'pending'
        && d.get('unitPrice', 0) == 0 && d.get('discPct', 0) == 0 && d.get('total', 0) == 0
        && d.qty is number && d.qty > 0 && d.qty <= 1000
        && d.patient is string && d.patient.size() > 0 && d.patient.size() <= 200
        && d.get('notes', '') is string && d.get('notes', '').size() <= 500
        && d.get('expectedDelivery', '') is string && d.get('expectedDelivery', '').size() <= 10
        && d.status in ['جديد', 'قيد التنفيذ', 'جاهز', 'تم التسليم'];
    }
    function labReadOk(c, labId) {
      return isMgr(c) || (isMember(c) && role(c) == 'doctor') || ownLab(c, labId);
    }
    match /clinics/{c}/labs/{labId} {
      allow read: if labReadOk(c, labId);
      allow create, delete: if isMgr(c);
      allow update: if isMgr(c)
        || (ownLab(c, labId)
            && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['lastActivityAt']));


      match /work/{wid} {
        allow read: if labReadOk(c, labId);
        allow create: if isMgr(c)
          || (ownLab(c, labId) && labWorkShapeOk(labId));
        allow update: if isMgr(c)
          || (ownLab(c, labId)
              && request.resource.data.labId == labId
              && (
                   (resource.data.get('approval', 'approved') == 'pending' && labWorkShapeOk(labId))
                || (request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status', 'statusAt', 'statusBy'])
                    && request.resource.data.status in ['جديد', 'قيد التنفيذ', 'جاهز', 'تم التسليم'])
              ));
        allow delete: if isMgr(c)
          || (ownLab(c, labId) && resource.data.get('approval', 'approved') == 'pending');
      }
      match /invoices/{iid} { allow read, write: if isMgr(c); }
      match /payments/{pid} {
        allow read: if isMgr(c) || ownLab(c, labId);
        allow write: if isMgrOk(c);
      }
      match /files/{fid} { allow read, write: if isMgr(c); }
    }


    // ===== طلبات تسجيل العيادات =====
    match /platformRegistry/{cid} {
      allow read: if isSupervisor() || (signedIn() && resource.data.uid == request.auth.uid);
      allow create: if isSupervisor()
        || (signedIn() && request.resource.data.uid == request.auth.uid && request.resource.data.status == 'pending');
      allow update, delete: if isSupervisor();
    }


    match /clinics/__platform__/{document=**} {
      allow read, write: if isSupervisor();
    }
  }
}
```
