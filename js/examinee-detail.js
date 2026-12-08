var App = window.App || {};

App.ExamineeDetail = (function () {
    async function render(examId, examineeId) {
        var t = App.I18n.t;
        var container = document.getElementById('app');
        App.showLoading();

        var exam = await App.Storage.getExam(examId);
        if (!exam || !exam.examinees[examineeId]) {
            App.Router.navigate('#/exam/' + examId);
            return;
        }

        var ex = exam.examinees[examineeId];

        var html = '<div class="examinee-detail-page">';
        html += '<button class="back-btn" id="btn-back-table">&larr; ' + t('back') + '</button>';
        html += '<h2 class="page-title">' + t('examineeDetails') + '</h2>';

        html += '<div class="detail-card">';

        // Photo section
        html += '<div class="photo-section">';
        if (ex.photoUrl) {
            html += '<img src="' + ex.photoUrl + '" class="examinee-photo" id="examinee-photo" alt="">';
        } else {
            html += '<div class="photo-placeholder" id="examinee-photo">&#128100;</div>';
        }
        html += '<div class="photo-actions">';
        html += '<label class="btn btn-sm btn-outline photo-upload-label">';
        html += t('uploadPhoto');
        html += '<input type="file" id="photo-input" accept="image/*" style="display:none">';
        html += '</label>';
        if (ex.photoUrl) {
            html += '<button class="btn btn-sm btn-danger" id="btn-remove-photo">' + t('removePhoto') + '</button>';
        }
        html += '</div>';
        html += '</div>';

        // Form
        html += '<div class="detail-form">';

        html += '<div class="form-row">';
        html += formGroup('firstName', t('firstName'), 'text', ex.firstName);
        html += formGroup('lastName', t('lastName'), 'text', ex.lastName);
        html += '</div>';

        html += '<div class="form-row">';
        // Dates normalized for display. Records imported from a spreadsheet before
        // the import was fixed hold Excel serials ("40640"), which a date input
        // shows as blank — and saving the form then wrote that blank back,
        // erasing the date. Normalizing here means opening and saving repairs them.
        html += formGroup('dateOfBirth', t('dateOfBirth'), 'date', App.Utils.normalizeDate(ex.dateOfBirth));
        html += '<div class="form-group">';
        html += '<label>' + t('age') + '</label>';
        html += '<input type="text" id="field-age" value="' + App.Utils.calculateAge(App.Utils.normalizeDate(ex.dateOfBirth)) + '" readonly class="readonly-field">';
        html += '</div>';
        html += '</div>';

        // The exam's belt systems narrow both rank dropdowns to those ladders,
        // with a "show all belts" escape rendered alongside.
        var beltOpts = { beltSystems: App.Utils.toBeltSystems(exam.beltSystems || exam.beltSystem) };
        html += App.Utils.buildRankSelect('field-rank', ex.rank, t('rank'), beltOpts);
        html += App.Utils.buildRankSelect('field-targetRank', ex.targetRank, t('targetRank'), beltOpts);
        html += clubSelectGroup(t('club'), ex.club || '');

        html += '<div class="form-row">';
        html += App.Utils.buildMonthYearField('field-trainingStartDate', t('trainingStartDate'), ex.trainingStartDate, false);
        html += formGroup('lastExamDate', t('lastExamDate'), 'date', App.Utils.normalizeDate(ex.lastExamDate));
        html += '</div>';

        html += formGroup('trainingsPerWeek', t('trainingsPerWeek'), 'number', ex.trainingsPerWeek);

        // Prerequisites section
        html += '<div class="prerequisites-section">';
        html += '<h3 class="section-title">' + t('prerequisites') + '</h3>';

        // Requirements for this exam not met, as saved (see checkRequirements).
        var reqLines = App.Utils.requirementMessages(App.Utils.checkRequirements(ex, exam.date));
        if (reqLines.length) {
            html += '<div class="req-warning"><strong>&#9888; ' + t('reqNotMet') + '</strong><ul>';
            reqLines.forEach(function (line) { html += '<li>' + App.Utils.escapeHtml(line) + '</li>'; });
            html += '</ul></div>';
        }

        // Gasshuku list (structured entries: location + date)
        html += '<div class="form-group">';
        html += '<label>' + t('gasshukusSinceLastExam') + '</label>';
        html += '<p class="field-explanation">' + t('gasshukusExplanation') + '</p>';
        html += '<div id="gasshuku-list"></div>';
        html += '<button type="button" class="btn btn-sm btn-outline" id="btn-add-gasshuku">+ ' + t('addGasshuku') + '</button>';
        html += '</div>';

        html += '<div class="form-group">';
        html += '<label>' + t('examPayment') + '</label>';
        html += '<select id="field-examPayment">';
        html += '<option value="">' + t('selectStatus') + '</option>';
        html += '<option value="paid"' + (ex.examPayment === 'paid' ? ' selected' : '') + '>' + t('paid') + '</option>';
        html += '<option value="unpaid"' + (ex.examPayment === 'unpaid' ? ' selected' : '') + '>' + t('unpaid') + '</option>';
        html += '<option value="exempt"' + (ex.examPayment === 'exempt' ? ' selected' : '') + '>' + t('exempt') + '</option>';
        html += '</select>';
        html += '</div>';

        // Shodan and above sub-section
        html += '<div class="shodan-subsection">';
        html += '<h4 class="subsection-title">' + t('shodanAndAbove') + '</h4>';
        html += '<div class="form-group">';
        html += '<label>' + t('beltTrainings') + '</label>';
        html += '<div id="belt-list"></div>';
        html += '<button type="button" class="btn btn-sm btn-outline" id="btn-add-belt">+ ' + t('addBeltTraining') + '</button>';
        html += '</div>';

        html += '<div class="form-group">';
        html += '<label>' + t('formSubmitted') + '</label>';
        html += '<select id="field-formSubmitted">';
        html += '<option value="">' + t('selectStatus') + '</option>';
        html += '<option value="submitted"' + (ex.formSubmitted === 'submitted' ? ' selected' : '') + '>' + t('submitted') + '</option>';
        html += '<option value="not_submitted"' + (ex.formSubmitted === 'not_submitted' ? ' selected' : '') + '>' + t('notSubmitted') + '</option>';
        html += '</select>';
        html += '</div>';

        html += '<div class="form-group">';
        html += '<label>' + t('theoryExamGrade') + '</label>';
        html += '<input type="text" id="field-theoryExamGrade" value="' + App.Utils.escapeHtml(String(ex.theoryExamGrade || '')) + '">';
        html += '</div>';

        html += '</div>'; // end shodan-subsection
        html += '</div>'; // end prerequisites-section

        // Past exams section — lazy-loaded after main form renders
        html += '<div class="past-exams-section">';
        html += '<h3 class="section-title">' + t('pastExams') + '</h3>';
        html += '<div id="past-exams-list" class="past-exams-list">' + t('loading') + '</div>';
        html += '<button type="button" class="btn btn-sm btn-outline" id="btn-merge-past">' + t('notThisPerson') + '</button>';
        html += '</div>';

        html += '<div class="form-actions">';
        html += '<button class="btn btn-primary" id="btn-save-examinee">' + t('save') + '</button>';
        html += '</div>';

        html += '</div>';
        html += '</div>';
        html += '</div>';

        container.innerHTML = html;
        App.Utils.renderGasshukuList(
            document.getElementById('gasshuku-list'),
            document.getElementById('btn-add-gasshuku'),
            ex.gasshukus || []
        );
        App.Utils.renderBeltTrainingsList(
            document.getElementById('belt-list'),
            document.getElementById('btn-add-belt'),
            Array.isArray(ex.beltTrainings) ? ex.beltTrainings : []
        );
        App.Utils.bindRankShowAll(container);
        bindEvents(examId, examineeId, exam);
    }

    // Dojo list lives in App.Utils.CLUBS — see buildClubSelect there.
    function clubSelectGroup(label, currentVal) {
        return App.Utils.buildClubSelect('field-club', currentVal, label);
    }

    function formGroup(fieldName, label, type, value) {
        var val = value !== undefined && value !== null ? value : '';
        var html = '<div class="form-group">';
        html += '<label for="field-' + fieldName + '">' + label + '</label>';
        html += '<input type="' + type + '" id="field-' + fieldName + '" value="' + App.Utils.escapeHtml(String(val)) + '"';
        if (type === 'number') html += ' min="0" max="20"';
        html += '>';
        html += '</div>';
        return html;
    }

    // `exam` is passed in rather than read from render()'s scope — it is a local
    // there, and referencing it from here threw "exam is not defined" on every
    // Save click, so no student's details could be saved at all.
    function bindEvents(examId, examineeId, exam) {
        document.getElementById('btn-back-table').addEventListener('click', function () {
            App.Router.navigate('#/exam/' + examId);
        });

        document.getElementById('btn-save-examinee').addEventListener('click', function () {
            saveExaminee(examId, examineeId, (exam && exam.date) || '');
        });

        document.getElementById('field-dateOfBirth').addEventListener('change', function () {
            var age = App.Utils.calculateAge(this.value);
            document.getElementById('field-age').value = age;
        });

        // Photo upload via Firebase Storage
        document.getElementById('photo-input').addEventListener('change', async function (e) {
            var file = e.target.files[0];
            if (!file) return;
            if (file.size > 5 * 1024 * 1024) {
                alert('Max file size: 5MB');
                return;
            }
            try {
                App.showToast(App.I18n.t('loading'));
                await App.PhotoUpload.uploadPhoto(examId, examineeId, file);
                render(examId, examineeId);
            } catch (err) {
                alert(err && err.message === 'image_unreadable'
                    ? App.I18n.t('photoUnreadable')
                    : App.I18n.t('error') + ': ' + err.message);
            }
        });

        var removePhotoBtn = document.getElementById('btn-remove-photo');
        if (removePhotoBtn) {
            removePhotoBtn.addEventListener('click', async function () {
                try {
                    await App.PhotoUpload.removePhoto(examId, examineeId);
                    render(examId, examineeId);
                } catch (err) {
                    alert(App.I18n.t('error') + ': ' + err.message);
                }
            });
        }

        // Past exams — fire-and-forget, fills in after main render
        loadPastExams(examId, examineeId);

        var mergeBtn = document.getElementById('btn-merge-past');
        if (mergeBtn) {
            mergeBtn.addEventListener('click', function () {
                openMergeModal(examId, examineeId);
            });
        }
    }

    async function loadPastExams(examId, examineeId) {
        var t = App.I18n.t;
        var listEl = document.getElementById('past-exams-list');
        if (!listEl) return;
        try {
            var exam = await App.Storage.getExam(examId);
            var ex = exam && exam.examinees && exam.examinees[examineeId];
            if (!ex) { listEl.textContent = t('error'); return; }
            ex.examId = examId; // for filter
            var matches = await App.Storage.findExamineeHistory(ex, examId);
            renderPastExamsList(matches, examId, examineeId);
        } catch (err) {
            console.error('loadPastExams failed:', err);
            listEl.textContent = t('error');
        }
    }

    function renderPastExamsList(matches, examId, examineeId) {
        var t = App.I18n.t;
        var listEl = document.getElementById('past-exams-list');
        if (!listEl) return;
        if (!matches.length) {
            listEl.innerHTML = '<p class="muted">' + t('noPastExams') + '</p>';
            return;
        }
        var html = '';
        matches.forEach(function (m) {
            html += '<div class="past-exam-card">';
            html += '<div class="past-exam-meta">';
            html += '<strong>' + App.Utils.escapeHtml(m.exam.name) + '</strong>';
            if (m.exam.date) html += '<span class="past-exam-date">' + App.Utils.formatDate(m.exam.date) + '</span>';
            html += '</div>';
            html += '<div class="past-exam-details">';
            if (m.examineeData.targetRank) {
                html += '<span class="past-exam-rank">' + App.Utils.escapeHtml(m.examineeData.targetRank) + '</span>';
            } else if (m.examineeData.rank) {
                html += '<span class="past-exam-rank">' + App.Utils.escapeHtml(m.examineeData.rank) + '</span>';
            }
            html += '</div>';
            html += '<div class="past-exam-actions">';
            html += '<a href="#/exam/' + m.exam.id + '/examinee/' + m.examineeId + '" class="btn btn-sm btn-outline">' + t('viewExam') + '</a>';
            html += '</div>';
            html += '</div>';
        });
        listEl.innerHTML = html;
    }

    function openMergeModal(examId, examineeId) {
        var t = App.I18n.t;
        var container = document.body;
        var existing = document.getElementById('merge-modal-overlay');
        if (existing) existing.remove();

        var overlay = document.createElement('div');
        overlay.className = 'modal-overlay';
        overlay.id = 'merge-modal-overlay';
        overlay.innerHTML =
            '<div class="modal modal-wide">' +
            '<h2>' + t('mergeWithExisting') + '</h2>' +
            '<div class="form-group">' +
            '<input type="search" id="merge-search-input" placeholder="' + t('searchPastExaminees') + '">' +
            '</div>' +
            '<div id="merge-candidates" class="merge-candidates"><p class="muted">' + t('searchPastExaminees') + '...</p></div>' +
            '<div class="modal-actions"><button class="btn btn-outline" id="btn-close-merge">' + t('cancel') + '</button></div>' +
            '</div>';
        container.appendChild(overlay);

        var input = document.getElementById('merge-search-input');
        var candEl = document.getElementById('merge-candidates');
        var currentExaminee = null;

        // Pre-fetch current examinee data once
        App.Storage.getExam(examId).then(function (exam) {
            currentExaminee = exam.examinees[examineeId];
        });

        var debounced = App.Utils.debounce(async function () {
            var q = input.value.trim();
            if (!q) {
                candEl.innerHTML = '<p class="muted">' + t('searchPastExaminees') + '...</p>';
                return;
            }
            candEl.innerHTML = '<p class="muted">' + t('loading') + '</p>';
            var results = await App.Storage.searchPastExamineesByName(q, currentExaminee || {}, examId);
            if (!results.length) {
                candEl.innerHTML = '<p class="muted">' + t('noPastExams') + '</p>';
                return;
            }
            var html = '';
            results.forEach(function (r) {
                var lid = r.exam.id + '__' + r.examineeId;
                html += '<div class="merge-candidate" data-lid="' + lid + '">';
                html += '<div class="cand-name">' + App.Utils.escapeHtml(r.examineeData.firstName + ' ' + r.examineeData.lastName) + '</div>';
                html += '<div class="cand-meta">';
                html += App.Utils.escapeHtml(r.exam.name);
                if (r.exam.date) html += ' · ' + App.Utils.formatDate(r.exam.date);
                if (r.examineeData.dateOfBirth) html += ' · ' + App.Utils.escapeHtml(r.examineeData.dateOfBirth);
                if (r.score >= 100) html += ' <span class="match-high">●</span>';
                html += '</div>';
                html += '<button class="btn btn-sm btn-primary cand-link-btn" data-lid="' + lid + '">' + t('linkRecord') + '</button>';
                html += '</div>';
            });
            candEl.innerHTML = html;
            candEl.querySelectorAll('.cand-link-btn').forEach(function (btn) {
                btn.addEventListener('click', async function () {
                    await App.Storage.linkExamineeRecord(examId, examineeId, btn.dataset.lid);
                    App.showToast(t('recordLinked'));
                    overlay.remove();
                    // Reload past exams to include the new link
                    loadPastExams(examId, examineeId);
                });
            });
        }, 300);

        input.addEventListener('input', debounced);
        document.getElementById('btn-close-merge').addEventListener('click', function () { overlay.remove(); });
        overlay.addEventListener('click', function (e) { if (e.target === overlay) overlay.remove(); });
        input.focus();
    }

    async function saveExaminee(examId, examineeId, examDate) {
        var data = {
            firstName: document.getElementById('field-firstName').value.trim(),
            lastName: document.getElementById('field-lastName').value.trim(),
            dateOfBirth: document.getElementById('field-dateOfBirth').value,
            rank: document.getElementById('field-rank').value,
            targetRank: document.getElementById('field-targetRank').value,
            club: document.getElementById('field-club').value.trim(),
            trainingStartDate: App.Utils.readMonthYear('field-trainingStartDate'),
            lastExamDate: document.getElementById('field-lastExamDate').value,
            trainingsPerWeek: document.getElementById('field-trainingsPerWeek').value,
            beltTrainings: App.Utils.readBeltTrainingsList(document.getElementById('belt-list')),
            gasshukus: App.Utils.readGasshukuList(document.getElementById('gasshuku-list')),
            examPayment: document.getElementById('field-examPayment').value,
            formSubmitted: document.getElementById('field-formSubmitted').value,
            theoryExamGrade: document.getElementById('field-theoryExamGrade').value.trim()
        };
        await App.Storage.updateExaminee(examId, examineeId, data);

        // Keep the public student directory in step with the trainer's edits, so a
        // returning student can still self-identify next season. Rank here is
        // whatever the trainer selected — the post-grading rank is resolved by the
        // explicit "Sync Student Directory" action in the exam toolbar.
        // Best-effort: a directory failure must never lose the trainer's save.
        try {
            var photoEl = document.getElementById('examinee-photo');
            await App.Storage.upsertStudentDirectory(
                Object.assign({}, data, { photoUrl: photoEl ? photoEl.src : '' }),
                {
                    currentRank: data.rank || '',
                    preferExistingRank: true,
                    sourceExamId: examId,
                    sourceExamineeId: examineeId,
                    sourceExamDate: examDate || ''
                }
            );
        } catch (e) {
            console.warn('studentDirectory upsert failed:', e);
        }

        App.showToast(App.I18n.t('dataSaved'));
        App.Router.navigate('#/exam/' + examId);
    }

    return { render: render };
})();
