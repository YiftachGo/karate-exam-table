var App = window.App || {};

App.Storage = (function () {

    // --- Settings (stay in localStorage - per device) ---

    function getSettings() {
        try {
            return JSON.parse(localStorage.getItem('krt_settings')) || { language: 'he' };
        } catch (e) {
            return { language: 'he' };
        }
    }

    function saveSettings(settings) {
        localStorage.setItem('krt_settings', JSON.stringify(settings));
    }

    // --- Exams (Firestore) ---

    async function getExamIndex() {
        var userId = App.Auth.getUserId();
        if (!userId) return [];
        try {
            var snapshot = await App.db.collection('exams')
                .where('trainerIds', 'array-contains', userId)
                .get();
            // Query actual examinee count from subcollections (the examineeCount field
            // on the exam doc is unreliable — unauthenticated self-registrants cannot update it)
            var exams = await Promise.all(snapshot.docs.map(async function (doc) {
                var d = doc.data();
                var countSnap = await App.db.collection('exams').doc(doc.id)
                    .collection('examinees').get();
                return {
                    id: doc.id,
                    name: d.name,
                    date: d.date,
                    createdAt: d.createdAt,
                    examineeCount: countSnap.size,
                    ownerId: d.ownerId,
                    // Dojo/class grouping. This projection is the only thing the
                    // exam list sees, so a field missing here is invisible to it.
                    dojo: d.dojo || '',
                    classGroup: d.classGroup || '',
                    groupKey: d.groupKey || '',
                    // 'prep' for a pre-exam training session, '' for an exam.
                    examType: d.examType || '',
                    // Coerces the legacy single-string beltSystem written before
                    // several systems could be selected.
                    beltSystems: App.Utils.toBeltSystems(d.beltSystems || d.beltSystem)
                };
            }));
            // Sort client-side (avoids needing composite index)
            exams.sort(function (a, b) {
                var ta = a.createdAt ? a.createdAt.toMillis ? a.createdAt.toMillis() : new Date(a.createdAt).getTime() : 0;
                var tb = b.createdAt ? b.createdAt.toMillis ? b.createdAt.toMillis() : new Date(b.createdAt).getTime() : 0;
                return tb - ta;
            });
            return exams;
        } catch (err) {
            console.error('getExamIndex error:', err);
            return [];
        }
    }

    async function getExam(examId) {
        var doc = await App.db.collection('exams').doc(examId).get();
        if (!doc.exists) return null;
        var exam = doc.data();
        exam.id = doc.id;

        // Load examinees subcollection
        var examineesSnap = await App.db.collection('exams').doc(examId)
            .collection('examinees').orderBy('order').get();
        exam.examinees = {};
        examineesSnap.docs.forEach(function (d) {
            exam.examinees[d.id] = Object.assign({ id: d.id }, d.data());
        });

        // Load grades subcollection
        var gradesSnap = await App.db.collection('exams').doc(examId)
            .collection('grades').get();
        exam.allGrades = {};
        gradesSnap.docs.forEach(function (d) {
            // Doc ID format: examineeId__trainerId
            var parts = d.id.split('__');
            var examineeId = parts[0];
            var trainerId = parts[1];
            if (!exam.allGrades[examineeId]) exam.allGrades[examineeId] = {};
            exam.allGrades[examineeId][trainerId] = Object.assign({ trainerId: trainerId }, d.data());
        });

        return exam;
    }

    // opts: { dojo, classGroup, beltSystems } — all optional. An exam with no dojo
    // and class belongs to no group, gets an empty groupKey, and behaves exactly
    // as exams did before grouping existed. An empty beltSystems means no belt
    // filtering, i.e. every ladder is offered.
    async function createExam(name, date, opts) {
        opts = opts || {};
        var userId = App.Auth.getUserId();
        var userName = App.Auth.getUserName();
        var dojo = opts.dojo || '';
        var classGroup = (opts.classGroup || '').trim();
        var beltSystems = App.Utils.toBeltSystems(opts.beltSystems);
        var groupKey = App.Utils.examGroupKey(dojo, classGroup);
        var examType = opts.examType === 'prep' ? 'prep' : '';
        var docRef = await App.db.collection('exams').add({
            examType: examType,
            name: name,
            date: date,
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
            updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
            ownerId: userId,
            trainerIds: [userId],
            trainerNames: {},
            invitationCode: '',
            examineeCount: 0,
            dojo: dojo,
            classGroup: classGroup,
            beltSystems: beltSystems,
            groupKey: groupKey
        });
        // Store trainer name mapping
        var nameUpdate = {};
        nameUpdate['trainerNames.' + userId] = userName;
        await docRef.update(nameUpdate);
        return {
            id: docRef.id, name: name, date: date,
            dojo: dojo, classGroup: classGroup,
            beltSystems: beltSystems,
            groupKey: groupKey,
            examType: examType
        };
    }

    async function deleteExam(examId) {
        var examRef = App.db.collection('exams').doc(examId);
        var snaps = await Promise.all([
            examRef.collection('examinees').get(),
            examRef.collection('grades').get(),
            examRef.collection('generalRemarks').get()
        ]);
        var allDocs = [];
        snaps.forEach(function (snap) { snap.docs.forEach(function (d) { allDocs.push(d.ref); }); });

        // Firestore batch limit is 500 — chunk accordingly
        for (var i = 0; i < allDocs.length; i += 500) {
            var batch = App.db.batch();
            allDocs.slice(i, i + 500).forEach(function (ref) { batch.delete(ref); });
            await batch.commit();
        }
        await examRef.delete();
    }

    // Snapshot the exam doc + all subcollections so an undo can fully restore it.
    async function captureExamForRestore(examId) {
        var examRef = App.db.collection('exams').doc(examId);
        var results = await Promise.all([
            examRef.get(),
            examRef.collection('examinees').get(),
            examRef.collection('grades').get(),
            examRef.collection('generalRemarks').get()
        ]);
        function pack(snap) {
            return snap.docs.map(function (d) { return { id: d.id, data: d.data() }; });
        }
        return {
            examId: examId,
            examData: results[0].exists ? results[0].data() : null,
            examinees: pack(results[1]),
            grades: pack(results[2]),
            generalRemarks: pack(results[3])
        };
    }

    async function restoreExamFromSnapshot(snapshot) {
        if (!snapshot || !snapshot.examData) return;
        var examRef = App.db.collection('exams').doc(snapshot.examId);
        await examRef.set(snapshot.examData);

        async function writeAll(collName, docs) {
            for (var i = 0; i < docs.length; i += 500) {
                var batch = App.db.batch();
                docs.slice(i, i + 500).forEach(function (entry) {
                    batch.set(examRef.collection(collName).doc(entry.id), entry.data);
                });
                await batch.commit();
            }
        }
        await writeAll('examinees', snapshot.examinees);
        await writeAll('grades', snapshot.grades);
        await writeAll('generalRemarks', snapshot.generalRemarks);
    }

    // Restores a previously deleted examinee document with its original ID.
    // Grades subcollection docs survive deletion so they come back automatically.
    async function restoreExaminee(examId, examineeId, data) {
        var payload = Object.assign({}, data);
        delete payload.id;
        await App.db.collection('exams').doc(examId)
            .collection('examinees').doc(examineeId).set(payload);
        // Put back the registration marker the delete released, or the restored
        // student could register a second time.
        if (payload.registrationKey) {
            try {
                await App.db.collection(REGISTRATIONS).doc(payload.registrationKey).set({
                    examId: examId,
                    invitationCode: payload.invitationCode || '',
                    createdAt: firebase.firestore.FieldValue.serverTimestamp()
                });
            } catch (e) { console.warn('could not restore registration marker', e); }
        }
    }

    // --- General exam remarks (per trainer, in dedicated subcollection) ---
    // Path: exams/{examId}/generalRemarks/{trainerId}

    async function saveGeneralRemarks(examId, text, opts) {
        var trainerId = App.Auth.getUserId();
        var trainerName = App.Auth.getUserName();
        var docRef = App.db.collection('exams').doc(examId)
            .collection('generalRemarks').doc(trainerId);
        var payload = {
            trainerId: trainerId,
            trainerName: trainerName,
            text: text,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        };
        if (opts) {
            if (opts.drawing !== undefined) payload.drawing = opts.drawing;
            if (opts.mode !== undefined) payload.mode = opts.mode;
        }
        await docRef.set(payload, { merge: true });
    }

    // Returns {[trainerId]: {name, text}} for all trainers who wrote remarks.
    async function getGeneralRemarks(examId) {
        var snap = await App.db.collection('exams').doc(examId)
            .collection('generalRemarks').get();
        var result = {};
        snap.docs.forEach(function (d) {
            var data = d.data();
            result[d.id] = {
                name: data.trainerName || d.id,
                text: data.text || '',
                drawing: data.drawing || '',
                mode: data.mode || 'text'
            };
        });
        return result;
    }

    // --- Category presets (global Firestore collection) ---

    async function savePreset(name, categoryOrder, customCategories) {
        var userId = App.Auth.getUserId();
        var userName = App.Auth.getUserName();
        await App.db.collection('categoryPresets').add({
            name: name,
            categoryOrder: categoryOrder,
            customCategories: customCategories || {},
            createdBy: userId,
            createdByName: userName,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    }

    async function getPresets() {
        var snap = await App.db.collection('categoryPresets')
            .orderBy('createdAt', 'desc').get();
        return snap.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); });
    }

    async function deletePreset(presetId) {
        await App.db.collection('categoryPresets').doc(presetId).delete();
    }

    async function addExaminee(examId, firstName, lastName, rank) {
        var examRef = App.db.collection('exams').doc(examId);
        var examineeRef = examRef.collection('examinees').doc();
        var examDoc = await examRef.get();
        var currentCount = (examDoc.data().examineeCount || 0);

        await examineeRef.set({
            firstName: firstName,
            lastName: lastName,
            dateOfBirth: '',
            rank: rank || '',
            targetRank: '',
            club: '',
            trainingStartDate: '',
            lastExamDate: '',
            trainingsPerWeek: '',
            beltTrainings: [],
            gasshukus: [],
            examPayment: '',
            photoUrl: '',
            order: currentCount,
            addedBy: 'trainer:' + App.Auth.getUserId(),
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });

        await examRef.update({
            examineeCount: firebase.firestore.FieldValue.increment(1),
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });

        return examineeRef.id;
    }

    async function removeExaminee(examId, examineeId) {
        var examineeRef = App.db.collection('exams').doc(examId)
            .collection('examinees').doc(examineeId);

        // Read first so the registration marker can be released: a student the
        // trainer removed must be able to register again.
        var regKey = '';
        try {
            var snap = await examineeRef.get();
            regKey = snap.exists ? (snap.data().registrationKey || '') : '';
        } catch (e) { /* the delete below still runs */ }

        // Delete examinee doc
        await examineeRef.delete();

        if (regKey) {
            try { await App.db.collection(REGISTRATIONS).doc(regKey).delete(); }
            catch (e) { console.warn('could not release registration marker', regKey, e); }
        }

        // Delete all grade docs for this examinee
        var gradesSnap = await App.db.collection('exams').doc(examId)
            .collection('grades')
            .where(firebase.firestore.FieldPath.documentId(), '>=', examineeId + '__')
            .where(firebase.firestore.FieldPath.documentId(), '<=', examineeId + '__\uf8ff')
            .get();
        var batch = App.db.batch();
        gradesSnap.docs.forEach(function (d) { batch.delete(d.ref); });
        await batch.commit();

        await App.db.collection('exams').doc(examId).update({
            examineeCount: firebase.firestore.FieldValue.increment(-1),
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    }

    async function updateExaminee(examId, examineeId, data) {
        // Remove undefined fields
        var cleanData = {};
        Object.keys(data).forEach(function (k) {
            if (data[k] !== undefined) cleanData[k] = data[k];
        });
        await App.db.collection('exams').doc(examId)
            .collection('examinees').doc(examineeId).update(cleanData);
    }

    async function updateGrade(examId, examineeId, categoryKey, value) {
        var trainerId = App.Auth.getUserId();
        var trainerName = App.Auth.getUserName();
        var gradeDocId = examineeId + '__' + trainerId;
        var gradeRef = App.db.collection('exams').doc(examId)
            .collection('grades').doc(gradeDocId);

        var updateData = {
            trainerId: trainerId,
            trainerName: trainerName,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        };
        updateData[categoryKey] = value;

        await gradeRef.set(updateData, { merge: true });
    }

    // --- Real-time listeners ---

    function subscribeToGrades(examId, callback) {
        return App.db.collection('exams').doc(examId)
            .collection('grades')
            .onSnapshot(function (snapshot) {
                var allGrades = {};
                snapshot.docs.forEach(function (d) {
                    var parts = d.id.split('__');
                    var examineeId = parts[0];
                    var trainerId = parts[1];
                    if (!allGrades[examineeId]) allGrades[examineeId] = {};
                    allGrades[examineeId][trainerId] = Object.assign({ trainerId: trainerId }, d.data());
                });
                callback(allGrades);
            });
    }

    function subscribeToExaminees(examId, callback) {
        return App.db.collection('exams').doc(examId)
            .collection('examinees').orderBy('order')
            .onSnapshot(function (snapshot) {
                var examinees = {};
                snapshot.docs.forEach(function (d) {
                    examinees[d.id] = Object.assign({ id: d.id }, d.data());
                });
                callback(examinees);
            });
    }

    // --- Trainer management ---

    async function addTrainerByEmail(examId, email) {
        try {
            // Normalize so we match regardless of how the user typed their email
            // and regardless of casing stored on the /users doc.
            var normalizedEmail = (email || '').trim().toLowerCase();
            var usersSnap = await App.db.collection('users')
                .where('email', '==', normalizedEmail).limit(1).get();
            if (usersSnap.empty) return { error: 'not_found' };

            var trainerDoc = usersSnap.docs[0];
            var trainerId = trainerDoc.id;
            var trainerName = trainerDoc.data().displayName || normalizedEmail;

            var updateData = {
                trainerIds: firebase.firestore.FieldValue.arrayUnion(trainerId),
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            };
            updateData['trainerNames.' + trainerId] = trainerName;

            await App.db.collection('exams').doc(examId).update(updateData);
            return { success: true, trainerId: trainerId, trainerName: trainerName };
        } catch (err) {
            console.error('addTrainerByEmail error:', err);
            return { error: 'permission_denied' };
        }
    }

    async function addTrainerById(examId, trainerId, trainerName) {
        var updateData = {
            trainerIds: firebase.firestore.FieldValue.arrayUnion(trainerId),
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        };
        updateData['trainerNames.' + trainerId] = trainerName;
        await App.db.collection('exams').doc(examId).update(updateData);
        return { success: true, trainerId: trainerId, trainerName: trainerName };
    }

    async function getKnownTrainers() {
        var userId = App.Auth.getUserId();
        try {
            var snapshot = await App.db.collection('exams')
                .where('trainerIds', 'array-contains', userId)
                .get();
            var trainers = {};
            snapshot.docs.forEach(function (doc) {
                var data = doc.data();
                var names = data.trainerNames || {};
                (data.trainerIds || []).forEach(function (tid) {
                    if (tid !== userId && !trainers[tid]) {
                        trainers[tid] = names[tid] || tid.slice(0, 8);
                    }
                });
            });
            return trainers;
        } catch (err) {
            console.error('getKnownTrainers error:', err);
            return {};
        }
    }

    // --- Invitation ---

    async function generateInvitationCode(examId) {
        var code = Math.random().toString(36).substring(2, 8).toUpperCase();
        var examRef = App.db.collection('exams').doc(examId);
        var examDoc = await examRef.get();
        var exam = examDoc.data();
        await examRef.update({ invitationCode: code });
        // Write public invitation doc — only code/name/date/beltSystems, not the
        // full exam. Belt-ladder names carry no PII and let the registration form
        // show the right belts.
        await App.db.collection('examInvitations').doc(examId).set({
            code: code,
            name: exam.name || '',
            date: exam.date || '',
            beltSystems: App.Utils.toBeltSystems(exam.beltSystems || exam.beltSystem),
            examType: exam.examType || ''
        });
        return code;
    }

    // Syncs the public examInvitations doc — called when trainer opens the invite modal
    // to ensure backward-compatible exams (created before examInvitations existed) still work
    async function syncInvitationDoc(examId, code, name, date, beltSystems, examType) {
        await App.db.collection('examInvitations').doc(examId).set({
            code: code,
            name: name || '',
            date: date || '',
            beltSystems: App.Utils.toBeltSystems(beltSystems),
            examType: examType || ''
        });
    }

    // An exam's public invitation details without checking a code — for the
    // self-edit page, whose secret is the edit token instead. null if none.
    async function getInvitationInfo(examId) {
        var doc = await App.db.collection('examInvitations').doc(examId).get();
        if (!doc.exists) return null;
        var inv = doc.data();
        return {
            id: examId, name: inv.name, date: inv.date,
            beltSystems: App.Utils.toBeltSystems(inv.beltSystems || inv.beltSystem),
            examType: inv.examType || ''
        };
    }

    async function verifyInvitationCode(examId, code) {
        // Read from the public examInvitations collection — never from the full exam doc
        var doc = await App.db.collection('examInvitations').doc(examId).get();
        if (!doc.exists) return null;
        var inv = doc.data();
        if (inv.code && inv.code === code.toUpperCase()) {
            return {
                id: examId, name: inv.name, date: inv.date,
                beltSystems: App.Utils.toBeltSystems(inv.beltSystems || inv.beltSystem),
                examType: inv.examType || ''
            };
        }
        return null;
    }

    // --- Registration markers: one person, one registration per exam ---
    //
    // examRegistrations/{examId}__{personKey} exists once someone with that name
    // and birthdate has registered for the exam. It is written in the same batch
    // as their examinee record, and the Firestore rule forbids updating one — so a
    // second registration of the same person turns that batch into an update of
    // an existing marker and Firebase refuses the whole thing.
    //
    // The marker holds no examinee ID. Anyone who knows a student's name and
    // birthdate can check whether they registered, but cannot get from there to
    // their record (which would also expose the token that allows editing it).

    var REGISTRATIONS = 'examRegistrations';

    function registrationId(examId, firstName, lastName, dob) {
        var key = App.Utils.personKey(firstName, lastName, dob);
        return key ? examId + '__' + key : '';
    }

    // 'registered' | 'free' | 'unknown'. Unknown covers a missing or broken rule
    // and network trouble; callers must treat it as "carry on", never as a block.
    async function checkRegistration(examId, firstName, lastName, dob) {
        var id = registrationId(examId, firstName, lastName, dob);
        if (!id) return 'unknown';
        try {
            var snap = await App.db.collection(REGISTRATIONS).doc(id).get();
            return snap.exists ? 'registered' : 'free';
        } catch (e) {
            return 'unknown';
        }
    }

    // opts: { linkedRecordIds, addedBy } — set for a returning student, so their
    // new record links back to the one it was prefilled from.
    //
    // Throws Error('already_registered') when this person is already registered
    // for the exam. If the marker cannot be written for any other reason — the
    // rule not deployed yet, or deployed wrong — the student is still registered,
    // just without the duplicate guard: a broken guard must never stop real
    // registrations.
    async function selfRegisterExaminee(examId, data, invitationCode, opts) {
        opts = opts || {};
        var examRef = App.db.collection('exams').doc(examId);
        var examineeRef = examRef.collection('examinees').doc();

        // Generate a random token the student will use to come back and edit their own registration
        var selfEditToken = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);

        var payload = {
            firstName: data.firstName,
            lastName: data.lastName,
            dateOfBirth: data.dateOfBirth || '',
            rank: data.rank || '',
            targetRank: data.targetRank || '',
            club: data.club || '',
            trainingStartDate: data.trainingStartDate || '',
            lastExamDate: data.lastExamDate || '',
            trainingsPerWeek: data.trainingsPerWeek || '',
            beltTrainings: Array.isArray(data.beltTrainings) ? data.beltTrainings : [],
            gasshukus: Array.isArray(data.gasshukus) ? data.gasshukus : [],
            examPayment: data.examPayment || '',
            photoUrl: data.photoUrl || '',
            order: 0,
            addedBy: opts.addedBy || 'self-registration',
            invitationCode: invitationCode,
            selfEditToken: selfEditToken,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        };
        if (Array.isArray(opts.linkedRecordIds) && opts.linkedRecordIds.length) {
            payload.linkedRecordIds = opts.linkedRecordIds;
        }
        // "examId__examineeId" of their record in the prep session before this
        // exam, so examiners can see what was noted there.
        if (opts.prepRecordId) payload.prepRecordId = opts.prepRecordId;

        var regId = registrationId(examId, data.firstName, data.lastName, data.dateOfBirth);
        var guarded = false;
        if (regId) {
            try {
                var batch = App.db.batch();
                // Stored so deleting the student can release the marker.
                batch.set(examineeRef, Object.assign({}, payload, { registrationKey: regId }));
                batch.set(App.db.collection(REGISTRATIONS).doc(regId), {
                    examId: examId,
                    invitationCode: invitationCode,
                    createdAt: firebase.firestore.FieldValue.serverTimestamp()
                });
                await batch.commit();
                guarded = true;
            } catch (e) {
                // Batches are all-or-nothing, so nothing was written. Find out why.
                if (await checkRegistration(examId, data.firstName, data.lastName, data.dateOfBirth) === 'registered') {
                    var dup = new Error('already_registered');
                    dup.code = 'already_registered';
                    throw dup;
                }
                console.warn('registration guard unavailable, registering without it:', e);
            }
        }
        if (!guarded) await examineeRef.set(payload);

        try {
            await examRef.update({
                examineeCount: firebase.firestore.FieldValue.increment(1),
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        } catch (e) {
            // May fail for unauthenticated registrants — count is cosmetic
            console.warn('Could not update exam count:', e);
        }

        return { id: examineeRef.id, selfEditToken: selfEditToken };
    }

    // Returns examinee data IFF the token matches. Used for student self-edit flow.
    async function getSelfRegistration(examId, examineeId, token) {
        var doc = await App.db.collection('exams').doc(examId)
            .collection('examinees').doc(examineeId).get();
        if (!doc.exists) return null;
        var data = doc.data();
        if (!data.selfEditToken || data.selfEditToken !== token) return null;
        return Object.assign({ id: doc.id }, data);
    }

    // Updates only personal fields (no grades, no order, no payment/form/theory).
    // Sends the unchanged selfEditToken so the Firestore rule can verify identity.
    async function selfUpdateRegistration(examId, examineeId, token, data) {
        var docRef = App.db.collection('exams').doc(examId)
            .collection('examinees').doc(examineeId);
        var snap = await docRef.get();
        if (!snap.exists) throw new Error('not_found');
        if (snap.data().selfEditToken !== token) throw new Error('invalid_token');

        var allowed = [
            'firstName', 'lastName', 'dateOfBirth', 'rank', 'club',
            'trainingStartDate', 'lastExamDate', 'trainingsPerWeek',
            'beltTrainings', 'gasshukus', 'photoUrl'
        ];
        var update = { selfEditToken: token };
        allowed.forEach(function (k) {
            if (data[k] !== undefined) update[k] = data[k];
        });
        update.updatedAt = firebase.firestore.FieldValue.serverTimestamp();
        await docRef.update(update);
    }

    // --- Student Directory (public, exact-key lookup only) ---
    //
    // A small public mirror of "who has tested with us before", so a returning
    // student on the unauthenticated invite page can identify themselves and get
    // a prefilled card instead of retyping everything.
    //
    // Why a mirror and not a query over exams/*/examinees: the invite page has no
    // Firebase user at all, and findExamineeHistory/searchPastExamineesByName both
    // start from getExamIndex(), which returns [] without a uid. More importantly,
    // this data includes minors' names, birthdates and photos — so the collection is
    // read ONLY by exact document ID and its Firestore rule must be:
    //
    //   match /studentDirectory/{key} {
    //     allow get:   if true;
    //     allow list:  if false;                  // <- load-bearing: no enumeration
    //     allow write: if request.auth != null;   // trainers only
    //   }
    //
    // Follows the same public-mirror pattern as examInvitations above.

    var DIRECTORY = 'studentDirectory';

    // Key shapes. The payload lives on the `full-` doc; everything else is a
    // pointer to it.
    //   full  — exact normalized name + DOB. Always tried first.
    //   skel  — consonant skeleton + DOB. Catches an optional vav/yod (כהן/כוהן).
    //   given / sur — one name + DOB + club, for when the *other* name was
    //           misspelled. The club is a third factor, so a guessed name alone
    //           reveals nothing.
    function _directoryKeys(firstName, lastName, dob, club) {
        var u = App.Utils;
        var f = u.looseName(firstName);
        var l = u.looseName(lastName);
        var sf = u.skeletonName(firstName);
        var sl = u.skeletonName(lastName);
        var d = u.dobDigits(dob);
        var c = u.looseClub(club);
        var full = 'full-' + f + '_' + l + '_' + d;
        var skel = 'skel-' + sf + '_' + sl + '_' + d;
        return {
            full: full,
            // Only useful when it actually differs from the exact key.
            skel: skel !== 'skel-' + f + '_' + l + '_' + d ? skel : null,
            given: c ? 'given-' + f + '_' + d + '_' + c : null,
            sur: c ? 'sur-' + l + '_' + d + '_' + c : null
        };
    }

    async function _getDirectoryDoc(key) {
        if (!key) return null;
        try {
            var doc = await App.db.collection(DIRECTORY).doc(key).get();
            return doc.exists ? doc.data() : null;
        } catch (e) {
            console.warn('studentDirectory lookup failed for', key, e);
            return null;
        }
    }

    // Follows a pointer doc through to its payload; passes a payload straight back.
    // An alias marked ambiguous resolves to nothing on purpose — two different
    // students share that looser key, so guessing one of them would be wrong.
    // The caller then falls through to asking for more detail (the club step).
    async function _resolveDirectoryEntry(doc) {
        if (!doc || doc.ambiguous) return null;
        if (doc.target) return await _getDirectoryDoc(doc.target);
        return doc;
    }

    // Exact name + DOB, then the consonant-skeleton fallback. Exact always wins,
    // so two similar names both present in the directory never cross over.
    async function lookupStudentDirectory(firstName, lastName, dob) {
        if (!App.Utils.dobDigits(dob)) return null;
        var keys = _directoryKeys(firstName, lastName, dob, '');
        var hit = await _getDirectoryDoc(keys.full);
        if (hit) return await _resolveDirectoryEntry(hit);
        if (keys.skel) {
            hit = await _getDirectoryDoc(keys.skel);
            if (hit) return await _resolveDirectoryEntry(hit);
        }
        return null;
    }

    // Tier 3: one of the two names was spelled differently. Requires the club as
    // an extra verification factor, then resolves the pointer to the payload.
    async function lookupStudentDirectoryByClub(firstName, lastName, dob, club) {
        if (!App.Utils.dobDigits(dob) || !club) return null;
        var keys = _directoryKeys(firstName, lastName, dob, club);
        var alias = await _getDirectoryDoc(keys.given);
        if (!alias) alias = await _getDirectoryDoc(keys.sur);
        return await _resolveDirectoryEntry(alias);
    }

    // Decide what an exam's recorded result means for a student. rank_approval is
    // stored per trainer on the grade doc as 'pass' | 'fail' | 'conditional:<text>'
    // | '', with the awarded rank alongside in rank_approval_newRank.
    //
    // The app defines no quorum or head-examiner rule, so this is deliberately
    // conservative: promote only if someone approved and nobody failed. A
    // disagreement resolves to 'none' and keeps the previous rank, which a trainer
    // or the student can correct. A conditional pass counts as a pass — consistent
    // with the grading UI, which offers the newRank dropdown for conditional too.
    //
    // Returns { verdict: 'pass' | 'fail' | 'none', awardedRank, newRank }.
    function resolveExamOutcome(trainerGrades, examineeData) {
        var ex = examineeData || {};
        var verdicts = [], awarded = '';
        (trainerGrades || []).forEach(function (g) {
            var v = g['rank_approval'] || '';
            if (!v) return;
            verdicts.push(v.indexOf('conditional:') === 0 ? 'pass' : v);
            if (!awarded && g['rank_approval_newRank']) awarded = g['rank_approval_newRank'];
        });

        var hasPass = verdicts.indexOf('pass') !== -1;
        var hasFail = verdicts.indexOf('fail') !== -1;

        var verdict = 'none';
        if (hasPass && !hasFail) verdict = 'pass';
        else if (hasFail && !hasPass) verdict = 'fail';
        // pass + fail together stays 'none' — trainers disagreed, don't guess.

        return {
            verdict: verdict,
            awardedRank: awarded,
            newRank: verdict === 'pass'
                ? (awarded || ex.targetRank || ex.rank || '')
                : (ex.rank || '')
        };
    }

    // Kept for the studentDirectory callers, which only need the resolved rank.
    function resolveCurrentRank(trainerGrades, examineeData) {
        return resolveExamOutcome(trainerGrades, examineeData).newRank;
    }

    // Upsert one student's directory entry. Trainer-authenticated only.
    // `currentRank` should already be resolved by the caller.
    async function upsertStudentDirectory(examineeData, opts) {
        opts = opts || {};
        var first = (examineeData.firstName || '').trim();
        var last = (examineeData.lastName || '').trim();
        // Normalized so a spreadsheet-imported birthdate (stored as an Excel serial
        // or D/M/Y text) keys the same as the YYYY-MM-DD a student types.
        var dob = App.Utils.normalizeDate(examineeData.dateOfBirth);
        var club = examineeData.club || '';

        // Without a name and a birthdate there is no usable key.
        if (!first || !last || !App.Utils.dobDigits(dob)) return false;

        var keys = _directoryKeys(first, last, dob, club);
        var sourceExamDate = opts.sourceExamDate || '';

        // Staleness guard: never let an older exam clobber a newer entry.
        var existing = await _getDirectoryDoc(keys.full);
        if (existing && existing.sourceExamDate && sourceExamDate &&
            existing.sourceExamDate > sourceExamDate) {
            return false;
        }

        // The post-grading sync resolves currentRank from the exam result and may
        // have promoted this student. A later edit of their personal details must
        // not silently demote them back to the pre-exam rank, so that path sets
        // preferExistingRank and we keep whatever the sync already resolved.
        var resolvedRank = opts.currentRank !== undefined ? opts.currentRank : (examineeData.rank || '');
        if (opts.preferExistingRank && existing && existing.currentRank) {
            resolvedRank = existing.currentRank;
        }

        var payload = {
            firstName: first,
            lastName: last,
            dateOfBirth: dob,
            club: club,
            currentRank: resolvedRank,
            trainingStartDate: App.Utils.normalizeMonth(examineeData.trainingStartDate),
            trainingsPerWeek: examineeData.trainingsPerWeek || '',
            // A prep session is not an exam: the student's last exam is still
            // the one they reported (or the one already on file), never the date
            // of the session.
            lastExamDate: opts.sourceIsPrep
                ? (App.Utils.normalizeDate(examineeData.lastExamDate) || (existing && existing.lastExamDate) || '')
                : (sourceExamDate || App.Utils.normalizeDate(examineeData.lastExamDate)),
            beltTrainings: Array.isArray(examineeData.beltTrainings) ? examineeData.beltTrainings : [],
            gasshukus: Array.isArray(examineeData.gasshukus) ? examineeData.gasshukus : [],
            photoUrl: examineeData.photoUrl || '',
            sourceExamId: opts.sourceExamId || '',
            sourceExamineeId: opts.sourceExamineeId || '',
            sourceExamDate: sourceExamDate,
            // Tells the registration form whether the gasshukus and belt
            // trainings above still count: answers given at a prep session are
            // still "since the last exam" at the exam that follows it.
            sourceIsPrep: !!opts.sourceIsPrep,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        };
        // NOTE: selfEditToken, invitationCode, examPayment, formSubmitted,
        // theoryExamGrade, linkedRecordIds and anything from `grades` are
        // deliberately absent. Do not add them — this doc is publicly readable.

        // Aliases point back at the payload. If an alias key is already claimed by
        // a *different* student, mark it ambiguous rather than stealing it — the
        // lookup then declines to guess and asks for the club instead.
        var aliasKeys = [keys.skel, keys.given, keys.sur].filter(Boolean);
        var aliasDocs = await Promise.all(aliasKeys.map(function (k) {
            return _getDirectoryDoc(k);
        }));

        var stamp = firebase.firestore.FieldValue.serverTimestamp();
        var batch = App.db.batch();
        batch.set(App.db.collection(DIRECTORY).doc(keys.full), payload);
        aliasKeys.forEach(function (k, i) {
            var prior = aliasDocs[i];
            var claimedByOther = prior && !prior.ambiguous &&
                prior.target && prior.target !== keys.full;
            batch.set(App.db.collection(DIRECTORY).doc(k),
                claimedByOther
                    ? { ambiguous: true, updatedAt: stamp }
                    : { target: keys.full, updatedAt: stamp });
        });
        await batch.commit();
        return true;
    }

    // Upsert a directory entry for every examinee in one exam.
    //   examinees        { examineeId: data }
    //   gradesByExaminee { examineeId: [gradeDoc, ...] }
    //
    // A permission error aborts the whole run and is rethrown with code
    // 'permission-denied'. It means the studentDirectory Firestore rule is missing
    // or wrong, so every other student would fail identically — and it must reach
    // the trainer. It used to be caught per student and counted as "skipped",
    // which made a sync that wrote nothing look like a sync that ran.
    //
    // noDob counts students with no usable birthdate. They cannot be keyed, so a
    // returning student can never find those records; the caller reports it so the
    // trainer can fill the dates in.
    // isPrep: the exam is a prep session — its result never changes anyone's rank.
    async function _syncDirectoryEntries(examId, examDate, examinees, gradesByExaminee, isPrep) {
        var ids = Object.keys(examinees || {});
        var synced = 0, skipped = 0, noDob = 0;
        for (var i = 0; i < ids.length; i++) {
            var id = ids[i];
            var data = examinees[id] || {};
            if (!App.Utils.dobDigits(data.dateOfBirth)) { noDob++; skipped++; continue; }
            var rank = isPrep ? (data.rank || '') : resolveCurrentRank(gradesByExaminee[id], data);
            try {
                var ok = await upsertStudentDirectory(data, {
                    currentRank: rank,
                    sourceExamId: examId,
                    sourceExamineeId: id,
                    sourceExamDate: examDate,
                    sourceIsPrep: !!isPrep
                });
                if (ok) synced++; else skipped++;
            } catch (e) {
                if (e && e.code === 'permission-denied') {
                    var denied = new Error('studentDirectory permission denied');
                    denied.code = 'permission-denied';
                    throw denied;
                }
                console.warn('directory sync failed for examinee', id, e);
                skipped++;
            }
        }
        return { synced: synced, skipped: skipped, noDob: noDob, total: ids.length };
    }

    // Loads one exam and syncs it. Used by the manual "Sync" menu action.
    async function syncStudentDirectoryForExam(examId) {
        var examDoc = await App.db.collection('exams').doc(examId).get();
        if (!examDoc.exists) throw new Error('not_found');
        var examDate = examDoc.data().date || '';
        var isPrep = App.Utils.isPrepExam(examDoc.data());

        var examineesSnap = await App.db.collection('exams').doc(examId)
            .collection('examinees').get();
        var examinees = {};
        examineesSnap.docs.forEach(function (d) { examinees[d.id] = d.data(); });

        // One read of the whole grades subcollection, then index by examinee.
        var gradesSnap = await App.db.collection('exams').doc(examId)
            .collection('grades').get();
        var gradesByExaminee = {};
        gradesSnap.docs.forEach(function (d) {
            var examineeId = d.id.split('__')[0];
            if (!gradesByExaminee[examineeId]) gradesByExaminee[examineeId] = [];
            gradesByExaminee[examineeId].push(d.data());
        });

        return _syncDirectoryEntries(examId, examDate, examinees, gradesByExaminee, isPrep);
    }

    // Syncs an exam already loaded by getExam() — its examinees and allGrades are
    // in memory, so this costs no reads beyond the directory's own.
    async function syncStudentDirectoryFromLoadedExam(exam) {
        var gradesByExaminee = {};
        Object.keys(exam.allGrades || {}).forEach(function (exId) {
            gradesByExaminee[exId] = Object.values(exam.allGrades[exId] || {});
        });
        return _syncDirectoryEntries(exam.id, exam.date || '', exam.examinees || {}, gradesByExaminee,
            App.Utils.isPrepExam(exam));
    }

    // --- Duplicate examinees: merge and dismiss (trainer only) ---

    var _MERGE_FILL_FIELDS = [
        'photoUrl', 'dateOfBirth', 'club', 'rank', 'targetRank',
        'trainingStartDate', 'lastExamDate', 'trainingsPerWeek',
        'examPayment', 'formSubmitted', 'theoryExamGrade', 'prepRecordId'
    ];

    function _isEmpty(v) {
        if (v == null) return true;
        if (Array.isArray(v)) return v.length === 0;
        return String(v).trim() === '';
    }

    // Folds each drop record into keepId, then deletes the drops.
    //   records: { id: data } for keepId and every drop id, as currently loaded.
    //
    // Only fills what the kept record is missing — never overwrites — so whatever
    // the trainer already corrected on the kept record wins. A photo on either
    // record therefore survives the merge.
    //
    // Drops must have no grades (the caller checks): their grade documents are
    // keyed by examinee ID and would be orphaned. Their registration markers are
    // left in place on purpose, so neither spelling can register again.
    //
    // Returns what is needed to undo it.
    async function mergeExaminees(examId, keepId, dropIds, records) {
        var examRef = App.db.collection('exams').doc(examId);
        var keep = records[keepId] || {};
        var patch = {};
        var linked = Array.isArray(keep.linkedRecordIds) ? keep.linkedRecordIds.slice() : [];

        dropIds.forEach(function (id) {
            var drop = records[id] || {};
            _MERGE_FILL_FIELDS.forEach(function (k) {
                if (_isEmpty(keep[k]) && _isEmpty(patch[k]) && !_isEmpty(drop[k])) patch[k] = drop[k];
            });
            ['gasshukus', 'beltTrainings'].forEach(function (k) {
                if (_isEmpty(keep[k]) && _isEmpty(patch[k]) && !_isEmpty(drop[k])) patch[k] = drop[k];
            });
            (drop.linkedRecordIds || []).forEach(function (l) {
                if (linked.indexOf(l) === -1) linked.push(l);
            });
            // Lets a later delete of the kept student release this marker too.
            if (!keep.registrationKey && !patch.registrationKey && drop.registrationKey) {
                patch.registrationKey = drop.registrationKey;
            }
        });
        if (linked.length) patch.linkedRecordIds = linked;

        var batch = App.db.batch();
        if (Object.keys(patch).length) {
            patch.updatedAt = firebase.firestore.FieldValue.serverTimestamp();
            batch.update(examRef.collection('examinees').doc(keepId), patch);
        }
        dropIds.forEach(function (id) {
            batch.delete(examRef.collection('examinees').doc(id));
        });
        batch.update(examRef, {
            examineeCount: firebase.firestore.FieldValue.increment(-dropIds.length),
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        await batch.commit();

        return { keepId: keepId, keepBefore: keep, drops: dropIds.map(function (id) {
            return { id: id, data: records[id] };
        }) };
    }

    async function undoMerge(examId, info) {
        var examRef = App.db.collection('exams').doc(examId);
        var batch = App.db.batch();
        var keepData = Object.assign({}, info.keepBefore);
        delete keepData.id;
        batch.set(examRef.collection('examinees').doc(info.keepId), keepData);
        info.drops.forEach(function (d) {
            var data = Object.assign({}, d.data);
            delete data.id;
            batch.set(examRef.collection('examinees').doc(d.id), data);
        });
        batch.update(examRef, {
            examineeCount: firebase.firestore.FieldValue.increment(info.drops.length),
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        await batch.commit();
    }

    // Remembers that these records are different people, for every trainer of the
    // exam, so they stop being flagged.
    async function markNotDuplicates(examId, ids) {
        var pairs = [];
        for (var i = 0; i < ids.length; i++) {
            for (var j = i + 1; j < ids.length; j++) {
                pairs.push([ids[i], ids[j]].sort().join('|'));
            }
        }
        if (!pairs.length) return pairs;
        await App.db.collection('exams').doc(examId).update({
            notDuplicates: firebase.firestore.FieldValue.arrayUnion.apply(null, pairs),
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        return pairs;
    }

    // --- Dojo/class groups ---

    // Most recent other exam sharing this exam's dojo+class, or null.
    // Matches client-side on the normalized groupKey: getExamIndex already pulls
    // the trainer's exams wholesale, so a second where() would only buy a
    // composite index to maintain.
    async function findPreviousExamInGroup(groupKey, excludeExamId) {
        if (!groupKey) return null;
        var all = await getExamIndex();
        var peers = all.filter(function (e) {
            return e.groupKey === groupKey && e.id !== excludeExamId;
        });
        if (!peers.length) return null;
        // Prefer the latest exam date; fall back to creation order (getExamIndex
        // already returns newest-created first).
        peers.sort(function (a, b) { return (b.date || '').localeCompare(a.date || ''); });
        return peers[0];
    }

    // The prep session this exam follows: the latest prep session of the same
    // dojo+class dated no later than the exam. null when there is none.
    // Reads only the exam documents (not getExamIndex, which also counts every
    // exam's students).
    async function findPrepSessionFor(exam) {
        var uid = App.Auth.getUserId();
        if (!uid || !exam || !exam.groupKey || App.Utils.isPrepExam(exam)) return null;
        var snap = await App.db.collection('exams')
            .where('trainerIds', 'array-contains', uid).get();
        var best = null;
        snap.docs.forEach(function (d) {
            var e = d.data();
            if (d.id === exam.id || !App.Utils.isPrepExam(e) || e.groupKey !== exam.groupKey) return;
            if (exam.date && e.date && e.date > exam.date) return;
            if (!best || (e.date || '') > (best.date || '')) best = { id: d.id, name: e.name, date: e.date || '' };
        });
        return best;
    }

    // Every identity already sitting in an exam, for spotting a student who would
    // be imported twice.
    async function _examineeKeysIn(examId) {
        var keys = {};
        if (!examId) return keys;
        try {
            var snap = await App.db.collection('exams').doc(examId)
                .collection('examinees').get();
            snap.docs.forEach(function (d) {
                keys[App.Utils.examineeMatchKey(d.data())] = true;
            });
        } catch (e) {
            // A failed check just means nothing gets flagged — never block the import.
            console.warn('duplicate check failed for', examId, e);
        }
        return keys;
    }

    // The highest `order` actually in use, so imported students append after the
    // existing ones. Deliberately not the examineeCount field, which is documented
    // as unreliable above — a stale count would collide orders and interleave the
    // new students among the current roster.
    async function _maxExamineeOrder(examId) {
        var max = -1;
        var snap = await App.db.collection('exams').doc(examId)
            .collection('examinees').get();
        snap.docs.forEach(function (d) {
            var o = d.data().order;
            if (typeof o === 'number' && o > max) max = o;
        });
        return max;
    }

    // Roster of another exam with each student's outcome resolved, ready for the
    // import review screen. One getExam call — it already stitches examinees and
    // allGrades together, so outcomes need no extra reads.
    //
    // targetExamId is optional; pass it to have each candidate flagged when
    // somebody with the same identity is already in that exam.
    async function getImportCandidates(sourceExamId, targetExamId) {
        var exam = await getExam(sourceExamId);
        if (!exam) return [];
        var present = targetExamId ? await _examineeKeysIn(targetExamId) : {};
        var fromPrep = App.Utils.isPrepExam(exam);
        var out = [];
        Object.keys(exam.examinees || {}).forEach(function (id) {
            var ex = exam.examinees[id];
            var byTrainer = (exam.allGrades && exam.allGrades[id]) || {};
            if (fromPrep) {
                // A prep session promotes nobody: same belt, same goal. What it
                // contributes is the recommendation to sit the exam.
                out.push({
                    examineeId: id,
                    firstName: ex.firstName || '',
                    lastName: ex.lastName || '',
                    dateOfBirth: ex.dateOfBirth || '',
                    oldRank: ex.rank || '',
                    previousTargetRank: ex.targetRank || '',
                    fromPrep: true,
                    recommendation: App.Utils.prepVerdict(Object.values(byTrainer)),
                    verdict: 'none',
                    newRank: ex.rank || '',
                    promoted: false,
                    newTargetRank: ex.targetRank || '',
                    alreadyPresent: !!present[App.Utils.examineeMatchKey(ex)],
                    order: typeof ex.order === 'number' ? ex.order : 0
                });
                return;
            }
            var outcome = resolveExamOutcome(Object.values(byTrainer), ex);
            out.push({
                examineeId: id,
                firstName: ex.firstName || '',
                lastName: ex.lastName || '',
                dateOfBirth: ex.dateOfBirth || '',
                oldRank: ex.rank || '',
                previousTargetRank: ex.targetRank || '',
                verdict: outcome.verdict,
                newRank: outcome.newRank,
                promoted: outcome.verdict === 'pass' && outcome.newRank !== (ex.rank || ''),
                // Passed -> the trainer picks a fresh goal. Failed or ungraded ->
                // they are re-testing for the same belt, so keep it.
                newTargetRank: outcome.verdict === 'pass' ? '' : (ex.targetRank || ''),
                alreadyPresent: !!present[App.Utils.examineeMatchKey(ex)],
                order: typeof ex.order === 'number' ? ex.order : 0
            });
        });
        out.sort(function (a, b) { return a.order - b.order; });
        return out;
    }

    // Brings students from another exam into targetExamId, each with the belt the
    // review screen showed. `items` holds the values the trainer just approved, so
    // what was reviewed is exactly what gets written.
    //
    // items: [{ examineeId, rank, targetRank }]
    async function importExaminees(sourceExamId, targetExamId, items) {
        if (!items || !items.length) return 0;

        var targetRef = App.db.collection('exams').doc(targetExamId);
        var targetDoc = await targetRef.get();
        var targetData = targetDoc.data() || {};
        var targetDojo = targetData.dojo || '';
        var nextOrder = (await _maxExamineeOrder(targetExamId)) + 1;

        var sourceDoc = await App.db.collection('exams').doc(sourceExamId).get();
        var sourceDate = sourceDoc.exists ? (sourceDoc.data().date || '') : '';
        var sourceIsPrep = sourceDoc.exists && App.Utils.isPrepExam(sourceDoc.data());

        var batch = App.db.batch();
        var added = 0;

        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            var snap = await App.db.collection('exams').doc(sourceExamId)
                .collection('examinees').doc(item.examineeId).get();
            if (!snap.exists) continue;
            var ex = snap.data();

            var record = {
                firstName: ex.firstName || '',
                lastName: ex.lastName || '',
                dateOfBirth: ex.dateOfBirth || '',
                // The reviewed values, not the source's.
                rank: item.rank || '',
                targetRank: item.targetRank || '',
                club: ex.club || targetDojo,
                trainingStartDate: ex.trainingStartDate || '',
                // They sat the source exam, so that is now their last exam —
                // unless it was a prep session, which is not an exam.
                lastExamDate: sourceIsPrep ? (ex.lastExamDate || '') : (sourceDate || ex.lastExamDate || ''),
                trainingsPerWeek: ex.trainingsPerWeek || '',
                beltTrainings: Array.isArray(ex.beltTrainings) ? ex.beltTrainings : [],
                gasshukus: Array.isArray(ex.gasshukus) ? ex.gasshukus : [],
                // Per-exam paperwork starts clean for the new exam.
                examPayment: '',
                formSubmitted: '',
                theoryExamGrade: '',
                photoUrl: ex.photoUrl || '',
                linkedRecordIds: [sourceExamId + '__' + item.examineeId],
                order: nextOrder + added,
                addedBy: 'imported:' + sourceExamId,
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            };
            if (sourceIsPrep) record.prepRecordId = sourceExamId + '__' + item.examineeId;
            batch.set(targetRef.collection('examinees').doc(), record);
            added++;
        }

        if (added > 0) {
            await batch.commit();
            await targetRef.update({
                examineeCount: firebase.firestore.FieldValue.increment(added),
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        }
        return added;
    }

    // --- Category Management ---

    async function updateCategoryOrder(examId, order) {
        await App.db.collection('exams').doc(examId).update({
            categoryOrder: order,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    }

    async function updateCustomCategories(examId, customCategories) {
        await App.db.collection('exams').doc(examId).update({
            customCategories: customCategories,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    }

    // --- Export/Import ---

    async function exportExam(examId) {
        var exam = await getExam(examId);
        if (!exam) return;
        var json = JSON.stringify(exam, null, 2);
        var blob = new Blob([json], { type: 'application/json' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = (exam.name || 'exam') + '.json';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    async function importExam(file, callback) {
        var reader = new FileReader();
        reader.onload = async function (e) {
            try {
                var data = JSON.parse(e.target.result);
                var userId = App.Auth.getUserId();
                var userName = App.Auth.getUserName();

                // Create exam doc
                // Keep this field set in step with createExam above.
                var examData = {
                    name: data.name || 'Imported Exam',
                    date: data.date || '',
                    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
                    updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
                    ownerId: userId,
                    trainerIds: [userId],
                    trainerNames: {},
                    invitationCode: '',
                    examineeCount: 0,
                    dojo: data.dojo || '',
                    classGroup: data.classGroup || '',
                    beltSystems: App.Utils.toBeltSystems(data.beltSystems || data.beltSystem),
                    groupKey: App.Utils.examGroupKey(data.dojo || '', data.classGroup || '')
                };
                examData.trainerNames[userId] = userName;

                var examRef = await App.db.collection('exams').add(examData);

                // Import examinees
                if (data.examinees) {
                    var examinees = typeof data.examinees === 'object' ? Object.values(data.examinees) : [];
                    for (var i = 0; i < examinees.length; i++) {
                        var ex = examinees[i];
                        var exRef = examRef.collection('examinees').doc();
                        await exRef.set({
                            firstName: ex.firstName || '',
                            lastName: ex.lastName || '',
                            dateOfBirth: ex.dateOfBirth || '',
                            rank: ex.rank || '',
                            club: ex.club || '',
                            trainingStartDate: ex.trainingStartDate || '',
                            lastExamDate: ex.lastExamDate || '',
                            trainingsPerWeek: ex.trainingsPerWeek || '',
                            photoUrl: ex.photoUrl || ex.photo || '',
                            order: i,
                            addedBy: 'import',
                            createdAt: firebase.firestore.FieldValue.serverTimestamp()
                        });

                        // Import grades for this examinee (old format: grades[oldId])
                        var oldId = ex.id || Object.keys(data.examinees)[i];
                        if (data.grades && data.grades[oldId]) {
                            var gradeDocId = exRef.id + '__' + userId;
                            var gradeData = Object.assign({}, data.grades[oldId], {
                                trainerId: userId,
                                trainerName: userName,
                                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                            });
                            await examRef.collection('grades').doc(gradeDocId).set(gradeData);
                        }
                        // New format: allGrades
                        if (data.allGrades && data.allGrades[oldId]) {
                            var trainers = Object.keys(data.allGrades[oldId]);
                            for (var j = 0; j < trainers.length; j++) {
                                var tid = trainers[j];
                                var gDocId = exRef.id + '__' + tid;
                                await examRef.collection('grades').doc(gDocId).set(data.allGrades[oldId][tid]);
                            }
                        }
                    }
                    await examRef.update({ examineeCount: examinees.length });
                }

                if (callback) callback(null);
            } catch (err) {
                if (callback) callback(err);
            }
        };
        reader.readAsText(file);
    }

    // --- Excel / CSV (students only) ---

    // Columns used for both export and import. Keep in sync with the registration form.
    var STUDENT_COLUMNS = [
        'firstName', 'lastName', 'dateOfBirth', 'rank', 'club',
        'trainingStartDate', 'lastExamDate', 'trainingsPerWeek',
        'beltTrainings', 'gasshukuCount', 'examPayment',
        'formSubmitted', 'theoryExamGrade'
    ];

    // The STUDENT_COLUMNS that hold a date and are shown in <input type="date">.
    var IMPORT_DATE_COLUMNS = ['dateOfBirth', 'trainingStartDate', 'lastExamDate'];

    function buildStudentRows(exam) {
        var header = STUDENT_COLUMNS.map(function (k) { return App.I18n.t(k); });
        var rows = [header];
        var examinees = Object.values(exam.examinees || {}).sort(function (a, b) {
            return (a.order || 0) - (b.order || 0);
        });
        examinees.forEach(function (ex) {
            rows.push(STUDENT_COLUMNS.map(function (k) {
                var v = ex[k];
                if (v == null) return '';
                if (Array.isArray(v)) return String(v.length);
                return String(v);
            }));
        });
        return rows;
    }

    async function exportExamineesToExcel(examId) {
        if (typeof XLSX === 'undefined') throw new Error('XLSX library not loaded');
        var exam = await getExam(examId);
        if (!exam) return;
        var rows = buildStudentRows(exam);
        var ws = XLSX.utils.aoa_to_sheet(rows);
        // Right-to-left for Hebrew
        ws['!rtl'] = true;
        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Examinees');
        XLSX.writeFile(wb, (exam.name || 'exam') + '-נבחנים.xlsx');
    }

    async function exportExamineesToCsv(examId) {
        var exam = await getExam(examId);
        if (!exam) return;
        var rows = buildStudentRows(exam);
        // Quote fields containing comma, quote, or newline; escape quotes by doubling.
        var csv = rows.map(function (row) {
            return row.map(function (val) {
                var s = String(val == null ? '' : val);
                if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
                return s;
            }).join(',');
        }).join('\r\n');
        // UTF-8 BOM so Excel/Sheets render Hebrew correctly
        var blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = (exam.name || 'exam') + '-נבחנים.csv';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    // Simple CSV parser — handles quoted fields with embedded commas/newlines/quotes.
    function parseCsv(text) {
        // Strip BOM
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
        var rows = [];
        var row = [];
        var field = '';
        var inQuotes = false;
        for (var i = 0; i < text.length; i++) {
            var ch = text[i];
            if (inQuotes) {
                if (ch === '"') {
                    if (text[i + 1] === '"') { field += '"'; i++; }
                    else { inQuotes = false; }
                } else {
                    field += ch;
                }
            } else {
                if (ch === '"') { inQuotes = true; }
                else if (ch === ',') { row.push(field); field = ''; }
                else if (ch === '\r') { /* ignore */ }
                else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
                else { field += ch; }
            }
        }
        // Flush final field/row
        if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
        return rows;
    }

    // Imports examinees from .xlsx or .csv into the given exam.
    // Expects first row to be headers matching either English keys (STUDENT_COLUMNS)
    // or translated labels (via i18n). Unknown columns are ignored.
    async function importExamineesFromFile(examId, file) {
        var name = file.name.toLowerCase();
        var rows;

        if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
            if (typeof XLSX === 'undefined') throw new Error('XLSX library not loaded');
            var buf = await file.arrayBuffer();
            var wb = XLSX.read(buf, { type: 'array' });
            var ws = wb.Sheets[wb.SheetNames[0]];
            rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
        } else if (name.endsWith('.csv')) {
            var text = await file.text();
            rows = parseCsv(text);
        } else {
            throw new Error('unsupported_format');
        }

        // Drop trailing empty rows
        while (rows.length && rows[rows.length - 1].every(function (v) { return v === '' || v == null; })) {
            rows.pop();
        }
        if (rows.length < 2) throw new Error('no_data');

        // Build header → column-key map. Accept either raw English key or localized label.
        var headers = rows[0].map(function (h) { return String(h || '').trim(); });
        var labelToKey = {};
        STUDENT_COLUMNS.forEach(function (k) {
            labelToKey[k] = k;
            labelToKey[App.I18n.t(k)] = k;
        });
        var colKeys = headers.map(function (h) { return labelToKey[h] || null; });
        if (!colKeys.some(function (k) { return k === 'firstName'; })) {
            throw new Error('missing_firstName_column');
        }

        // Fetch current max order so new rows append at the end
        var examRef = App.db.collection('exams').doc(examId);
        var existingSnap = await examRef.collection('examinees').get();
        var maxOrder = -1;
        existingSnap.docs.forEach(function (d) {
            var o = d.data().order;
            if (typeof o === 'number' && o > maxOrder) maxOrder = o;
        });

        var batch = App.db.batch();
        var added = 0;
        for (var r = 1; r < rows.length; r++) {
            var row = rows[r];
            // Skip fully empty rows
            if (row.every(function (v) { return v === '' || v == null; })) continue;

            var data = {};
            STUDENT_COLUMNS.forEach(function (k) { data[k] = ''; });
            colKeys.forEach(function (key, idx) {
                if (key) data[key] = row[idx] == null ? '' : String(row[idx]).trim();
            });
            if (!data.firstName) continue;

            // Excel hands date cells back as serial numbers ("40640"), and text
            // dates arrive day-first. Store YYYY-MM-DD so the date fields show them
            // and a returning student's typed birthdate can match. Anything that
            // will not parse is kept as given rather than silently dropped.
            IMPORT_DATE_COLUMNS.forEach(function (k) {
                if (data[k]) data[k] = App.Utils.normalizeDate(data[k]) || data[k];
            });

            var newRef = examRef.collection('examinees').doc();
            batch.set(newRef, Object.assign({}, data, {
                photoUrl: '',
                order: maxOrder + 1 + added,
                addedBy: 'imported',
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            }));
            added++;
        }

        if (added > 0) {
            await batch.commit();
            try {
                await examRef.update({
                    examineeCount: firebase.firestore.FieldValue.increment(added),
                    updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                });
            } catch (e) { /* count cosmetic */ }
        }
        return added;
    }

    // Thin wrapper for top-level exam field updates (e.g. renaming).
    async function updateExam(examId, data) {
        var payload = Object.assign({}, data, {
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        await App.db.collection('exams').doc(examId).update(payload);
    }

    // --- User preferences (per-trainer global settings: quick tags, etc.) ---

    // Throws when there is no signed-in user rather than returning {}.
    // "Not signed in yet" and "this trainer has no preferences" have to be
    // distinguishable: the caller caches the result, and caching an empty object
    // for the first case makes stored folders look deleted — and then lets the
    // next write overwrite them.
    async function getUserPreferences() {
        var uid = App.Auth.getUserId();
        if (!uid) throw new Error('not_signed_in');
        var snap = await App.db.collection('users').doc(uid).get();
        return snap.exists ? (snap.data().preferences || {}) : {};
    }

    // Live preferences for the signed-in trainer. Used instead of a one-shot read
    // so folders created on one device appear on their others without a refresh,
    // and so a read that failed once heals itself rather than leaving the cache
    // stuck on stale or empty data.
    // Returns an unsubscribe function; null when nobody is signed in.
    function subscribeToUserPreferences(onChange, onError) {
        var uid = App.Auth.getUserId();
        if (!uid) return null;
        return App.db.collection('users').doc(uid).onSnapshot(function (snap) {
            onChange(snap.exists ? (snap.data().preferences || {}) : {});
        }, function (err) {
            console.error('preferences subscription failed:', err);
            if (typeof onError === 'function') onError(err);
        });
    }

    async function updateUserPreferences(patch) {
        var uid = App.Auth.getUserId();
        if (!uid) return;
        var ref = App.db.collection('users').doc(uid);
        // Ensure preferences sub-object exists
        await ref.set({ preferences: {} }, { merge: true });
        // Apply dotted-path updates
        var update = {};
        Object.keys(patch).forEach(function (k) {
            update['preferences.' + k] = patch[k];
        });
        await ref.update(update);
    }

    // --- Past exam history search ---

    function _normalizeName(s) {
        return (s || '').trim().toLowerCase();
    }

    // Returns an array of {exam, examineeId, examineeData, grades} entries from past exams
    // that match the same person by (firstName + lastName + dateOfBirth).
    // Skips currentExamId. Sorted by exam date descending.
    async function findExamineeHistory(currentExaminee, currentExamId) {
        var allExams = await getExamIndex();
        var keyFor = function (data) {
            return _normalizeName(data.firstName) + '|' +
                   _normalizeName(data.lastName) + '|' +
                   (data.dateOfBirth || '');
        };
        var targetKey = keyFor(currentExaminee);
        var linkedIds = Array.isArray(currentExaminee.linkedRecordIds) ? currentExaminee.linkedRecordIds : [];

        var matches = [];
        for (var i = 0; i < allExams.length; i++) {
            var ex = allExams[i];
            if (ex.id === currentExamId) continue;
            var examineesSnap;
            try {
                examineesSnap = await App.db.collection('exams').doc(ex.id)
                    .collection('examinees').get();
            } catch (e) {
                console.warn('findExamineeHistory: failed to read examinees for', ex.id, e);
                continue;
            }
            examineesSnap.docs.forEach(function (d) {
                var data = d.data();
                var linkId = ex.id + '__' + d.id;
                var isMatch = (keyFor(data) === targetKey) || (linkedIds.indexOf(linkId) !== -1);
                if (isMatch) {
                    matches.push({
                        exam: ex,
                        examineeId: d.id,
                        examineeData: data
                    });
                }
            });
        }
        matches.sort(function (a, b) {
            return (b.exam.date || '') > (a.exam.date || '') ? 1 : -1;
        });
        return matches;
    }

    // Free-form search across all examinees in all exams (for the manual merge UI).
    // Returns up to 25 candidates ranked by match quality.
    async function searchPastExamineesByName(query, currentExamineeData, currentExamId) {
        var allExams = await getExamIndex();
        var q = _normalizeName(query);
        if (!q) return [];
        var targetDob = currentExamineeData ? (currentExamineeData.dateOfBirth || '') : '';
        var results = [];
        for (var i = 0; i < allExams.length; i++) {
            var ex = allExams[i];
            if (ex.id === currentExamId) continue;
            var snap;
            try {
                snap = await App.db.collection('exams').doc(ex.id).collection('examinees').get();
            } catch (e) { continue; }
            snap.docs.forEach(function (d) {
                var data = d.data();
                var fullName = _normalizeName(data.firstName) + ' ' + _normalizeName(data.lastName);
                if (fullName.indexOf(q) === -1) return;
                var score = 0;
                if (data.dateOfBirth && data.dateOfBirth === targetDob) score += 100;
                if (fullName === q) score += 50;
                if (fullName.indexOf(q) === 0) score += 10;
                results.push({
                    exam: ex,
                    examineeId: d.id,
                    examineeData: data,
                    score: score
                });
            });
        }
        results.sort(function (a, b) { return b.score - a.score; });
        return results.slice(0, 25);
    }

    // Append an examId__examineeId to linkedRecordIds on the current examinee.
    async function linkExamineeRecord(examId, examineeId, linkedId) {
        var ref = App.db.collection('exams').doc(examId)
            .collection('examinees').doc(examineeId);
        await ref.update({
            linkedRecordIds: firebase.firestore.FieldValue.arrayUnion(linkedId)
        });
    }

    return {
        getSettings: getSettings,
        saveSettings: saveSettings,
        getExamIndex: getExamIndex,
        getExam: getExam,
        createExam: createExam,
        updateExam: updateExam,
        deleteExam: deleteExam,
        captureExamForRestore: captureExamForRestore,
        restoreExamFromSnapshot: restoreExamFromSnapshot,
        restoreExaminee: restoreExaminee,
        saveGeneralRemarks: saveGeneralRemarks,
        getGeneralRemarks: getGeneralRemarks,
        savePreset: savePreset,
        getPresets: getPresets,
        deletePreset: deletePreset,
        addExaminee: addExaminee,
        removeExaminee: removeExaminee,
        updateExaminee: updateExaminee,
        updateGrade: updateGrade,
        subscribeToGrades: subscribeToGrades,
        subscribeToExaminees: subscribeToExaminees,
        addTrainerByEmail: addTrainerByEmail,
        generateInvitationCode: generateInvitationCode,
        syncInvitationDoc: syncInvitationDoc,
        getInvitationInfo: getInvitationInfo,
        verifyInvitationCode: verifyInvitationCode,
        selfRegisterExaminee: selfRegisterExaminee,
        getSelfRegistration: getSelfRegistration,
        selfUpdateRegistration: selfUpdateRegistration,
        lookupStudentDirectory: lookupStudentDirectory,
        lookupStudentDirectoryByClub: lookupStudentDirectoryByClub,
        upsertStudentDirectory: upsertStudentDirectory,
        syncStudentDirectoryForExam: syncStudentDirectoryForExam,
        syncStudentDirectoryFromLoadedExam: syncStudentDirectoryFromLoadedExam,
        resolveCurrentRank: resolveCurrentRank,
        resolveExamOutcome: resolveExamOutcome,
        checkRegistration: checkRegistration,
        mergeExaminees: mergeExaminees,
        undoMerge: undoMerge,
        markNotDuplicates: markNotDuplicates,
        findPreviousExamInGroup: findPreviousExamInGroup,
        findPrepSessionFor: findPrepSessionFor,
        getImportCandidates: getImportCandidates,
        importExaminees: importExaminees,
        exportExam: exportExam,
        importExam: importExam,
        exportExamineesToExcel: exportExamineesToExcel,
        exportExamineesToCsv: exportExamineesToCsv,
        importExamineesFromFile: importExamineesFromFile,
        updateCategoryOrder: updateCategoryOrder,
        updateCustomCategories: updateCustomCategories,
        addTrainerById: addTrainerById,
        getKnownTrainers: getKnownTrainers,
        getUserPreferences: getUserPreferences,
        subscribeToUserPreferences: subscribeToUserPreferences,
        updateUserPreferences: updateUserPreferences,
        findExamineeHistory: findExamineeHistory,
        searchPastExamineesByName: searchPastExamineesByName,
        linkExamineeRecord: linkExamineeRecord
    };
})();
