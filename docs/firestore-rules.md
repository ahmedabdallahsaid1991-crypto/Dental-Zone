# قواعد Firestore المنشورة — Dental Zone

> **الأحدث (١ يناير ٢٠٢٧):** النص الكامل الجاهز للصق هو `docs/firestore-rules-full-2027-01-01.txt` (شال مجموعة `calls`، وأضاف فيديو للرسايل الخاصة، وشدّد حقول الشات). الملف ده سجل للنسخة الأقدم، راجع الملف الأحدث قبل أي نشر.

> **دي نسخة القواعد المنشورة في الكونسول — آخر نشر: ٢٧ ديسمبر ٢٠٢٦ — الكونسول هو المرجع.**
>
> **آخر تحديث (٢٧ ديسمبر ٢٠٢٦):** اتضافت قواعد ٤ مجموعات جديدة: `queue` (حجوزات العيادة اليومية) · `packages` · `instructions` · `approvalReqs` — البلوكات موجودة تحت في قسم «يوميات العيادة / الطابور». نسخة النص الكامل الجاهز للصق: `docs/firestore-rules-full-2026-12-27.txt`.
>
> **تحديث (٢٨ ديسمبر ٢٠٢٦ — خصوصية أعلى):** الرسايل الخاصة بقت في مجموعة منفصلة `dm` — القواعد بتسمح **للطرفين بس** (اللي بعت واللي مستلم) يقرأوها، ولا حتى المدير يقدر يقراها. ومجموعة `chat` بقت لرسايل الفريق بس (ممنوع إنشاء رسالة فيها `to`). نفس الاسم للرابط (`docs/firestore-rules-full-2026-12-28.txt` اتحدّث) + نسخة باسم `docs/firestore-rules-full-2026-12-28b.txt`.
>
> **إضافة (٢٨ ديسمبر ٢٠٢٦):** مجموعة `pushSubs` (اشتراكات إشعارات Web Push — إشعار والتطبيق مقفول). كل جهاز يكتب/يمسح اشتراكه هو بس، وأعضاء الشات يقدروا يقرأوا الاشتراكات عشان يبعتوا إشعارات. النص الكامل الجاهز للصق: `docs/firestore-rules-full-2026-12-28.txt` (بيشمل تعديل الريأكشن + `pushSubs`).
>
> **إضافة (٢٧ ديسمبر ٢٠٢٦):** قواعد مجموعتين جديدتين `presence` (الموجودون دلوقتي) و`chat` (شات الفريق) — اتضاف لاحقًا في نفس اليوم تعديل على قاعدة `chat`: أي عضو يقدر يضيف/يشيل **ريأكشن** على رسالة أي حد (بتغيير حقل `reactions` بس) من غير ما يقدر يعدّل النص. لو منشرتش التعديل ده، الريأكشن هيشتغل على رسايلك بس. انسخ البلوكين من قسم «الموجودون الآن / شات الفريق» تحت (أو الصق نسخة النص الكامل من `docs/firestore-rules-full-2026-12-27b.txt`) وانشرها من الكونسول.
>
> المشروع: `dental-zone-941e4` · المسار: Firebase Console ← Firestore Database ← Rules.
> الملف ده نسخة مراجَعة للمراجعة وتاريخ التغييرات بس. أي تعديل بيتم ويُنشر من الكونسول، وبعد النشر يتحدّث الملف ده.
> المقترح اللي كان هنا قبل كده (نسخة أضعف، فيها `match /{document=**}` بيسمح لأي عضو يكتب أي حاجة) اتشال — **متلصقوش في الكونسول**.

## آخر تحديث: ٢٦ ديسمبر ٢٠٢٦ — الاعتماد قبل قراءة بيانات المرضى والحركات

اتنشر تعديل واحد بس (٥ أسطر + تعليق): دالتين جداد `isClinicOwner` و`activeMember` (العضو الفعال = معتمد أو مالك العيادة)، و`isMgr` · `isStaffRole` · `isStockRole` · `isLabUser` بقوا يستخدموا `activeMember` بدل `isMember`. التفاصيل والفرق الكامل في `docs/firestore-rules-proposed.md`. **مفيش أي قاعدة تانية اتغيرت** — اتأكدت بمقارنة النص المنشور قبل وبعد.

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

    // ===== يوميات العيادة / الطابور =====
    match /clinics/{c}/queue/{id} {
      allow read, create, update: if isFin(c);
      allow delete: if isMgrOk(c);
    }

    // ===== الباكدجات =====
    match /clinics/{c}/packages/{id} {
      allow read, create, update: if isFin(c);
      allow delete: if isMgrOk(c);
    }

    // ===== تعليمات الفريق =====
    match /clinics/{c}/instructions/{id} {
      allow read: if isFin(c);
      allow create, update, delete: if isMgr(c);
    }

    // ===== طلبات الاعتماد =====
    match /clinics/{c}/approvalReqs/{id} {
      allow read, create: if isFin(c);
      allow update, delete: if isMgr(c);
    }

    // ===== الموجودون الآن (presence) =====
    match /clinics/{c}/presence/{uid} {
      allow read: if isMember(c) || isSupervisor();
      allow write: if signedIn() && isMember(c) && request.auth.uid == uid;
    }

    // ===== شات الفريق =====
    match /clinics/{c}/chat/{id} {
      allow read: if isFin(c) || isStockRole(c);
      // رسايل الفريق بس — الرسايل الخاصة مكانها مجموعة dm
      allow create: if (isFin(c) || isStockRole(c))
        && request.resource.data.uid == request.auth.uid
        && !request.resource.data.keys().hasAny(['to','toName']);
      // صاحب الرسالة يعدّل/يمسح رسالته، والمدير يعدّل/يمسح أي رسالة
      allow update: if isMgr(c)
        || ((isFin(c) || isStockRole(c)) && resource.data.uid == request.auth.uid)
        // أي عضو في الشات يقدر يضيف/يشيل ريأكشن بس، من غير ما يغيّر نص الرسالة أو صاحبها
        || ((isFin(c) || isStockRole(c))
            && request.resource.data.uid == resource.data.uid
            && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['reactions']));
      allow delete: if isMgr(c) || ((isFin(c) || isStockRole(c)) && resource.data.uid == request.auth.uid);
    }

    // ===== الرسايل الخاصة (بين شخصين بس) =====
    match /clinics/{c}/dm/{id} {
      // الطرفين بس (اللي بعت واللي مستلم) — ولا المدير يقدر يقراها
      allow read: if (isFin(c) || isStockRole(c))
        && request.auth.uid in resource.data.members;
      // المرسل بس ينشئ، والمستلم لازم يكون مختلف عنه، ومجموعة members هي الاتنين بس
      allow create: if (isFin(c) || isStockRole(c))
        && request.resource.data.uid == request.auth.uid
        && request.resource.data.keys().hasAny(['to'])
        && request.resource.data.to != request.auth.uid
        && request.resource.data.keys().hasOnly(['id','uid','name','role','text','ts','at','to','toName','replyTo','reactions','members'])
        && request.resource.data.members == [request.resource.data.uid, request.resource.data.to];
      // صاحب الرسالة يعدّل رسالته (من غير تغيير الطرفين)، والطرفين يقدروا يضيفوا/يشيلوا رياكشن بس
      allow update: if (isFin(c) || isStockRole(c))
        && request.auth.uid in resource.data.members
        && request.resource.data.uid == resource.data.uid
        && request.resource.data.to == resource.data.to
        && request.resource.data.members == resource.data.members
        && (resource.data.uid == request.auth.uid
            || request.resource.data.diff(resource.data).affectedKeys().hasOnly(['reactions']));
      // الحذف لصاحب الرسالة بس
      allow delete: if (isFin(c) || isStockRole(c)) && resource.data.uid == request.auth.uid;
    }

    // ===== اشتراكات إشعارات Web Push (والتطبيق مقفول) =====
    match /clinics/{c}/pushSubs/{id} {
      // أي عضو في الشات يقدر يقرا اشتراكات زمايله عشان يبعتلهم إشعار لما يبعت رسالة
      allow read: if isFin(c) || isStockRole(c);
      // كل جهاز يكتب اشتراكه هو بس، وباسم صاحبه
      allow create, update: if signedIn() && isMember(c)
        && request.resource.data.uid == request.auth.uid
        && request.resource.data.keys().hasOnly(['uid','name','role','endpoint','p256dh','auth','ts','at']);
      allow delete: if signedIn() && isMember(c) && resource.data.uid == request.auth.uid;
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
    // طلب تعديل من المعمل على عمل معتمد: المعمل يقدر يحط/يشيل editPending بس، والباقي ثابت.
    function labEditPendingOk(labId) {
      let d = request.resource.data;
      if (d.labId != labId) return false;
      if (!d.get('editPending', null)) return true;
      let e = d.editPending;
      return e is map
        && e.keys().hasOnly(['date','patient','doctor','itemId','itemName','qty','notes','expectedDelivery','by','byUid','at'])
        && e.get('date','') is string && e.get('date','').size() >= 8 && e.get('date','').size() <= 10
        && e.get('patient','') is string && e.get('patient','').size() > 0 && e.get('patient','').size() <= 200
        && e.get('doctor','') is string && e.get('doctor','').size() <= 100
        && e.get('itemId','') is string && e.get('itemName','') is string
        && e.get('qty', 0) is number && e.qty > 0 && e.qty <= 1000
        && e.get('notes','') is string && e.get('notes','').size() <= 500
        && e.get('expectedDelivery','') is string && e.get('expectedDelivery','').size() <= 10
        && e.get('by','') is string && e.get('byUid','') is string && e.get('at','') is string;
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
                || (request.resource.data.diff(resource.data).affectedKeys().hasOnly(['editPending'])
                    && labEditPendingOk(labId))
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
