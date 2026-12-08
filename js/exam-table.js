var App = window.App || {};

App.ExamTable = (function () {
    var currentExamId = null;
    var unsubGrades = null;
    var unsubExaminees = null;
    var autoSave = null;
    var cachedExam = null;
    var cachedGrades = {};
    var cachedExaminees = {};
    var categoryOrder = null;
    var customCategories = null;
    var dragSrcEl = null;
    var dragType = null; // 'category' or 'examinee'
    var isTouch = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);
    var selectMode = false;
    var selectedExamineeIds = new Set();

    // --- Prep sessions (אימון הכנה) ---
    //
    // Graded exactly like an exam. The final category stores the same
    // 'pass' | 'fail' | 'conditional:<text>' values, but means a recommendation
    // to sit the rank exam, so only its name and button labels change — and
    // there is no new-rank picker, since nobody is promoted by a prep session.

    function isPrep() { return App.Utils.isPrepExam(cachedExam); }

    // Categories in display order, with the final category renamed in a prep
    // session (unless the trainer gave it a name of their own).
    function examCategories() {
        var cats = App.Utils.getCategoriesOrdered(categoryOrder, customCategories);
        if (!isPrep()) return cats;
        var t = App.I18n.t;
        return cats.map(function (c) {
            if (c.key !== 'rank_approval' || (customCategories && customCategories.rank_approval)) return c;
            return Object.assign({}, c, { he: t('prepRecommendationCat', 'he'), en: t('prepRecommendationCat', 'en') });
        });
    }

    // Label for a stored rank_approval value, worded for this exam's type.
    function verdictLabel(val) {
        var t = App.I18n.t;
        var prep = isPrep();
        if (val && val.indexOf('conditional:') === 0) return prep ? t('prepConditional') : t('conditionalPass');
        if (val === 'pass') return prep ? t('prepRecommended') : t('pass');
        if (val === 'fail') return prep ? t('prepNotYet') : t('fail');
        return val;
    }

    // --- Grading view: grid / one category / one student ---
    //
    // A real exam moves both ways through the grid: the group performs a category
    // together early on, then students perform individually later. The full grid
    // is 15 categories x N students, so on the tablet used during an exam the cell
    // you want is usually off-screen in both directions.
    //
    // Both focused views transpose the grid into a plain vertical list, which
    // removes horizontal scrolling entirely — the thing that hurts most on a
    // tablet. They emit the same `.grade-cell` wrapper as the grid, so every
    // existing handler and the live updateGradeCells() refresh keep working.

    // Not 'krt_examview' — that key already belongs to the exam list's card/list
    // toggle, and reusing it would make the two screens fight over one value.
    var VIEW_KEY = 'krt_gradeview';
    var _view = null;          // 'grid' | 'category' | 'student'
    var _focusCatKey = null;
    var _focusExamineeId = null;

    function getView() {
        if (_view) return _view;
        try {
            var v = localStorage.getItem(VIEW_KEY);
            _view = (v === 'category' || v === 'student') ? v : 'grid';
        } catch (e) { _view = 'grid'; }
        return _view;
    }

    function setView(v) {
        _view = v;
        try { localStorage.setItem(VIEW_KEY, v); } catch (e) {}
    }

    // Which category/student you were on, per exam — a tablet that sleeps and
    // reloads mid-exam should come back where you left it, not at the top.
    function _focusKey() { return 'krt_gradefocus_' + currentExamId; }

    function loadFocus() {
        try {
            var raw = JSON.parse(localStorage.getItem(_focusKey()) || '{}');
            _focusCatKey = raw.catKey || null;
            _focusExamineeId = raw.examineeId || null;
        } catch (e) { _focusCatKey = null; _focusExamineeId = null; }
    }

    function saveFocus() {
        try {
            localStorage.setItem(_focusKey(), JSON.stringify({
                catKey: _focusCatKey, examineeId: _focusExamineeId
            }));
        } catch (e) {}
    }

    // --- Draft / private mode helpers ---

    function renderDraftToggle() {
        if (!currentExamId) return '';
        var t = App.I18n.t;
        var userId = App.Auth.getUserId();
        var priv = App.Draft.isPrivate(currentExamId);
        var pending = App.Draft.pendingCount(currentExamId, userId);
        // Two-segment toggle. Clicking the inactive segment switches mode.
        // When in draft mode with pending entries, the draft segment shows a count.
        var draftLabel = '🔒 ' + t('privateMode') + (pending ? ' (' + pending + ')' : '');
        var pubLabel = '🔓 ' + t('publishedMode');
        var html = '<div class="draft-toggle" id="draft-toggle" role="tablist">';
        html += '<button class="draft-toggle-seg' + (priv ? ' active' : '') + '" data-mode="private" type="button">' + draftLabel + '</button>';
        html += '<button class="draft-toggle-seg' + (!priv ? ' active' : '') + '" data-mode="published" type="button">' + pubLabel + '</button>';
        html += '</div>';
        // Inline progress placeholder used during publish
        html += '<span class="publish-progress" id="publish-progress" style="display:none"></span>';
        return html;
    }

    // Routes a grade save to localStorage (draft) or Firestore depending on current mode.
    function saveGrade(examineeId, catKey, value) {
        var userId = App.Auth.getUserId();
        if (App.Draft.isPrivate(currentExamId)) {
            App.Draft.setGrade(currentExamId, userId, examineeId, catKey, value);
            updateDraftBadge();
        } else {
            App.Storage.updateGrade(currentExamId, examineeId, catKey, value);
            // A rank decision changes the belt a returning student will be offered
            // next time. Draft grades are deliberately excluded — not final yet.
            if (catKey.indexOf('rank_approval') === 0) scheduleDirectorySync();
        }
    }

    // The exam as it stands right now, in the shape getExam() returns, for the
    // student-directory sync.
    function _liveExamForSync() {
        if (!cachedExam || !currentExamId) return null;
        return {
            id: currentExamId,
            date: cachedExam.date || '',
            examinees: cachedExaminees || {},
            allGrades: cachedGrades || {}
        };
    }

    function scheduleDirectorySync() {
        if (!App.DirectorySync || !currentExamId) return;
        App.DirectorySync.scheduleExam(currentExamId, _liveExamForSync);
    }

    function updateDraftBadge() {
        // Update the private (draft) segment label with current pending count
        var seg = document.querySelector('.draft-toggle-seg[data-mode="private"]');
        if (!seg) return;
        var t = App.I18n.t;
        var userId = App.Auth.getUserId();
        var pending = App.Draft.pendingCount(currentExamId, userId);
        seg.textContent = '🔒 ' + t('privateMode') + (pending ? ' (' + pending + ')' : '');
    }

    async function render(examId) {
        currentExamId = examId;
        resetPrepState();
        // Resume the category/student this exam was left on, so a tablet that
        // reloaded mid-exam comes back in place.
        loadFocus();
        var container = document.getElementById('app');
        App.showLoading();

        cachedExam = await App.Storage.getExam(examId);
        if (!cachedExam) {
            App.Router.navigate('#/');
            return;
        }

        cachedExaminees = cachedExam.examinees || {};
        cachedGrades = cachedExam.allGrades || {};
        categoryOrder = cachedExam.categoryOrder || App.Utils.DEFAULT_CATEGORY_ORDER;
        customCategories = cachedExam.customCategories || {};

        autoSave = App.Utils.debounce(function (examineeId, catKey, value) {
            saveGrade(examineeId, catKey, value);
        }, 300);

        renderTable();

        // Keep the returning-student directory current without anyone pressing
        // "Sync". Uses what getExam() already loaded; a no-op when nothing changed
        // since this device last synced the exam.
        if (App.DirectorySync) App.DirectorySync.syncExam(cachedExam);

        // Notes from the prep session this exam follows, if any.
        ensurePrepLoaded();

        unsubGrades = App.Storage.subscribeToGrades(examId, function (allGrades) {
            cachedGrades = allGrades;
            updateGradeCells();
        });

        unsubExaminees = App.Storage.subscribeToExaminees(examId, function (examinees) {
            cachedExaminees = examinees;
            renderTable();
            ensurePrepLoaded();
            // Includes students who just registered themselves through the invite
            // link — syncing them now is what lets them be found at their next exam.
            scheduleDirectorySync();
        });

        return cleanup;
    }

    function cleanup() {
        if (unsubGrades) { unsubGrades(); unsubGrades = null; }
        if (unsubExaminees) { unsubExaminees(); unsubExaminees = null; }
    }

    function renderTable() {
        var t = App.I18n.t;
        var lang = App.I18n.getLang();
        var container = document.getElementById('app');
        var exam = cachedExam;
        var examinees = getSortedExaminees();
        var categories = examCategories();
        var currentUserId = App.Auth.getUserId();
        var isOwner = exam.ownerId === currentUserId;
        var trainerNames = exam.trainerNames || {};
        var trainerIds = exam.trainerIds || [];
        var otherTrainers = trainerIds.filter(function (id) { return id !== currentUserId; });
        var view = getView();
        var cellCtx = {
            currentUserId: currentUserId,
            otherTrainers: otherTrainers,
            trainerNames: trainerNames
        };

        var html = '<div class="exam-table-page">';
        html += '<button class="back-btn" id="btn-back-list">&larr; ' + t('back') + '</button>';
        html += '<div class="toolbar">';
        html += '<h2 class="page-title">' + App.Utils.escapeHtml(exam.name) + '</h2>';
        if (isPrep()) html += '<span class="prep-pill">' + t('prepSession') + '</span>';
        html += '<span class="exam-date-badge">' + (exam.date ? App.Utils.formatDate(exam.date) : '') + '</span>';
        html += '<span class="exam-date-badge">' + examinees.length + ' ' + t('examinees') + '</span>';
        html += '<div class="toolbar-spacer"></div>';
        html += '<button class="btn btn-primary" id="btn-add-examinee">+ ' + t('addExaminee') + '</button>';
        html += '<button class="btn btn-outline" id="btn-general-remarks">' + t('generalRemarks') + '</button>';
        // Selecting students to bulk-grade is a grid concept — there are no student
        // columns to tick in the focused views.
        if (view === 'grid') {
            html += '<button class="btn btn-outline' + (selectMode ? ' active' : '') + '" id="btn-select-mode">' + (selectMode ? t('exitSelectMode') : t('selectMode')) + '</button>';
        }
        html += renderDraftToggle();
        html += renderViewSwitch(view);

        // Manage Test dropdown — collapses import/export/share/invite.
        // Note two distinct imports: "import-from-exam" pulls students from another
        // exam, "import" reads an xlsx/csv/json file.
        html += '<div class="menu-wrapper" id="manage-test-wrapper">';
        html += '<button class="btn btn-outline" id="btn-manage-test">' + t('manageTest') + ' &#9662;</button>';
        html += '<div class="menu-dropdown" id="manage-test-menu">';
        html += '<button class="menu-item" data-action="manage-categories">' + t('manageCategories') + '</button>';
        html += '<button class="menu-item" data-action="import-from-exam">' + t('importFromExam') + '</button>';
        html += '<button class="menu-item" data-action="import">' + t('importStudents') + '</button>';
        html += '<button class="menu-item" data-action="export">' + t('export') + '</button>';
        html += '<button class="menu-item" data-action="sync-directory">' + t('syncStudentDirectory') + '</button>';
        if (isOwner) {
            html += '<button class="menu-item" data-action="share">' + t('shareExam') + '</button>';
            html += '<button class="menu-item" data-action="invite">' + t('inviteExaminees') + '</button>';
        }
        html += '</div></div>';
        html += '<input type="file" id="import-students-file" accept=".xlsx,.csv,.json" style="display:none">';
        html += '</div>';

        // Trainer chips row
        if (trainerIds.length > 0) {
            html += '<div class="trainer-chips">';
            html += '<span class="trainer-chips-label">' + t('examiners') + ':</span>';
            trainerIds.forEach(function (id) {
                var name = trainerNames[id] || id.slice(0, 6);
                html += '<span class="trainer-chip">' + App.Utils.escapeHtml(name) + '</span>';
            });
            html += '</div>';
        }

        html += renderDuplicateBanner(examinees);

        if (examinees.length === 0) {
            // A fresh exam is exactly where a trainer looks for "bring last term's
            // students over", so surface it here rather than only in the menu.
            html += '<div class="empty-state empty-state-exam">';
            html += '<p>' + t('addExaminee') + '</p>';
            html += '<div class="empty-state-actions">';
            html += '<button class="btn btn-primary" id="btn-empty-add-examinee">+ ' + t('addExaminee') + '</button>';
            html += '<button class="btn btn-outline" id="btn-empty-import-exam">' + t('importFromExam') + '</button>';
            html += '</div>';
            html += '</div>';
        } else if (view === 'category') {
            html += renderCategoryFocus(examinees, categories, cellCtx);
        } else if (view === 'student') {
            html += renderStudentFocus(examinees, categories, cellCtx);
        } else {
            html += '<div class="table-wrapper">';
            html += '<table class="grading-table">';

            // Header row - examinees are draggable
            html += '<thead><tr>';
            html += '<th class="sticky-col category-header">';
            html += '<div class="cat-header-content">';
            html += '<span>' + t('category') + '</span>';
            // Labeled sort button — replaces the ambiguous ⋮ dropdown.
            // "Manage categories" moved to the Manage Test toolbar dropdown.
            html += '<button class="btn btn-sm btn-outline cat-sort-btn" id="btn-cat-sort" title="' + t('sort') + '">↕ ' + t('sort') + '</button>';
            html += '</div>';
            html += '</th>';
            examinees.forEach(function (ex, idx) {
                var rankColor = App.Utils.getRankColorClass(ex.targetRank || ex.rank);
                html += '<th class="examinee-header ' + rankColor + '" data-id="' + ex.id + '" data-order="' + idx + '"' + (isTouch ? '' : ' draggable="true"') + '>';
                html += '<div class="examinee-header-content">';
                if (selectMode) {
                    html += '<input type="checkbox" class="examinee-select-cb" data-id="' + ex.id + '"' + (selectedExamineeIds.has(ex.id) ? ' checked' : '') + '>';
                }
                html += '<button class="btn btn-sm export-rec-btn" data-id="' + ex.id + '" title="' + t('exportRecommendation') + '">&#128196;</button>';
                html += '<div class="drag-handle" title="' + t('dragToReorder') + '">&#8942;&#8942;</div>';
                if (ex.photoUrl) {
                    html += '<img src="' + ex.photoUrl + '" class="examinee-thumb" alt="">';
                }
                html += '<a href="#/exam/' + currentExamId + '/examinee/' + ex.id + '" class="examinee-name-link">';
                html += App.Utils.escapeHtml(ex.firstName + ' ' + ex.lastName);
                html += '</a>';
                html += reqFlag(ex);
                if (ex.rank) {
                    html += '<span class="examinee-rank">' + App.Utils.escapeHtml(ex.rank) + '</span>';
                }
                if (ex.targetRank && ex.targetRank !== ex.rank) {
                    html += '<span class="examinee-target-rank" title="' + t('targetRank') + '">→ ' + App.Utils.escapeHtml(ex.targetRank) + '</span>';
                }
                html += prepSlot(ex);
                html += '<button class="btn btn-sm btn-danger remove-examinee-btn" data-id="' + ex.id + '" title="' + t('removeExaminee') + '">&#10005;</button>';
                html += '</div>';
                html += '</th>';
            });
            html += '</tr></thead>';

            // Body rows
            html += '<tbody>';
            categories.forEach(function (cat, idx) {
                html += '<tr data-cat-key="' + cat.key + '" data-cat-order="' + idx + '">';
                html += '<td class="sticky-col category-cell">';
                html += cat[lang];
                html += '</td>';
                examinees.forEach(function (ex) {
                    html += '<td class="grade-cell" data-examinee="' + ex.id + '" data-category="' + cat.key + '">';
                    if (cat.type === 'passfail') {
                        html += renderPassFailCell(ex.id, cat.key, currentUserId, otherTrainers, trainerNames);
                    } else {
                        html += renderGradeCell(ex.id, cat.key, currentUserId, otherTrainers, trainerNames, cat);
                    }
                    html += '</td>';
                });
                html += '</tr>';
            });
            html += '</tbody>';

            html += '</table>';
            html += '</div>';
        }

        // Bulk action bar mount point — actual contents written by renderBulkBar()
        // after the table is in the DOM, so toggling selections doesn't re-render.
        if (selectMode && view === 'grid') {
            html += '<div class="bulk-action-bar-host" id="bulk-action-bar-host"></div>';
        }

        html += '</div>';
        html += '<div id="modal-container"></div>';
        container.innerHTML = html;

        bindEvents();
        bindDragDrop();
        autoResizeTextareas();
        renderBulkBar();
        fillPrepChips();
        // Lazy-attach autocomplete to grade textareas once the index is built
        attachAutocompleteWhenReady();
    }

    function renderViewSwitch(view) {
        var t = App.I18n.t;
        var segs = [
            { key: 'grid', icon: '&#9638;', label: t('viewGrid') },
            { key: 'category', icon: '&#9776;', label: t('viewByCategory') },
            { key: 'student', icon: '&#128100;', label: t('viewByStudent') }
        ];
        var html = '<div class="grade-view-switch">';
        segs.forEach(function (s) {
            html += '<button class="grade-view-seg' + (view === s.key ? ' active' : '') +
                '" data-gradeview="' + s.key + '" title="' + s.label + '">' +
                s.icon + ' <span class="grade-view-label">' + s.label + '</span></button>';
        });
        html += '</div>';
        return html;
    }

    // --- Focused views ---

    // How many of `items` already carry a grade from this trainer, so the header can
    // say "8 / 12" — during an exam the useful question is what is still missing.
    function _gradedCount(pairs) {
        var uid = App.Auth.getUserId();
        var n = 0;
        pairs.forEach(function (p) {
            var g = (cachedGrades[p.examineeId] || {})[uid];
            if (!g) return;
            var v = g[p.catKey];
            var mark = g[p.catKey + '_mark'];
            var draw = g[p.catKey + '_drawing'];
            if ((v && String(v).trim()) || mark || draw) n++;
        });
        return n;
    }

    // Shared shell: big prev/next either side of a native <select> for jumping.
    // A native picker is the most reliable touch control here — the list can be 15
    // categories or 30 students, and the OS renders it as a proper scrollable sheet.
    function _focusNav(opts) {
        var t = App.I18n.t;
        var esc = App.Utils.escapeHtml;
        var html = '<div class="focus-nav">';
        html += '<button class="btn focus-nav-btn" id="focus-prev"' +
            (opts.index <= 0 ? ' disabled' : '') + ' title="' + t('previous') + '">&#8249;</button>';
        html += '<div class="focus-nav-mid">';
        html += '<select id="focus-select" class="focus-select">';
        opts.items.forEach(function (it, i) {
            html += '<option value="' + esc(it.value) + '"' + (i === opts.index ? ' selected' : '') + '>' +
                esc(it.label) + '</option>';
        });
        html += '</select>';
        html += '<div class="focus-nav-meta">';
        html += '<span class="focus-position">' + (opts.index + 1) + ' / ' + opts.items.length + '</span>';
        html += '<span class="focus-progress' + (opts.graded === opts.total ? ' complete' : '') + '">' +
            opts.graded + ' / ' + opts.total + ' ' + t('gradedCount') + '</span>';
        html += '</div>';
        html += '</div>';
        html += '<button class="btn focus-nav-btn" id="focus-next"' +
            (opts.index >= opts.items.length - 1 ? ' disabled' : '') + ' title="' + t('next') + '">&#8250;</button>';
        html += '</div>';
        return html;
    }

    // Emits the same `.grade-cell` wrapper the grid uses, so the existing handlers
    // and updateGradeCells() bind to these identically.
    function _focusCell(ex, cat, ctx) {
        var html = '<div class="grade-cell focus-cell" data-examinee="' + ex.id +
            '" data-category="' + cat.key + '">';
        if (cat.type === 'passfail') {
            html += renderPassFailCell(ex.id, cat.key, ctx.currentUserId, ctx.otherTrainers, ctx.trainerNames);
        } else {
            html += renderGradeCell(ex.id, cat.key, ctx.currentUserId, ctx.otherTrainers, ctx.trainerNames, cat);
        }
        html += '</div>';
        return html;
    }

    // One category, every student as a row.
    function renderCategoryFocus(examinees, categories, ctx) {
        var t = App.I18n.t;
        var lang = App.I18n.getLang();
        var esc = App.Utils.escapeHtml;

        var idx = 0;
        categories.forEach(function (c, i) { if (c.key === _focusCatKey) idx = i; });
        var cat = categories[idx];
        if (!cat) return '<div class="empty-state"><p>' + t('noCategories') + '</p></div>';
        // Persist the resolved key, not just explicit navigation — otherwise
        // switching into this view and reloading would lose your place.
        _focusCatKey = cat.key;
        saveFocus();

        var pairs = examinees.map(function (ex) {
            return { examineeId: ex.id, catKey: cat.key };
        });

        var html = '<div class="focus-view" data-focus="category">';
        html += _focusNav({
            index: idx,
            items: categories.map(function (c) { return { value: c.key, label: c[lang] || c.key }; }),
            graded: _gradedCount(pairs),
            total: examinees.length
        });

        html += '<div class="focus-list">';
        examinees.forEach(function (ex) {
            var rankColor = App.Utils.getRankColorClass(ex.targetRank || ex.rank);
            html += '<div class="focus-row ' + rankColor + '">';
            html += '<div class="focus-row-head">';
            if (ex.photoUrl) {
                html += '<img src="' + ex.photoUrl + '" class="focus-row-thumb" alt="">';
            }
            html += '<div class="focus-row-titles">';
            html += '<a href="#/exam/' + currentExamId + '/examinee/' + ex.id + '" class="focus-row-name">' +
                esc(ex.firstName + ' ' + ex.lastName) + '</a>';
            html += reqFlag(ex);
            if (ex.rank) html += '<span class="focus-row-sub">' + esc(ex.rank) + '</span>';
            html += prepSlot(ex);
            html += '</div>';
            html += '</div>';
            html += _focusCell(ex, cat, ctx);
            html += '</div>';
        });
        html += '</div></div>';
        return html;
    }

    // One student, every category as a row.
    function renderStudentFocus(examinees, categories, ctx) {
        var t = App.I18n.t;
        var lang = App.I18n.getLang();
        var esc = App.Utils.escapeHtml;

        var idx = 0;
        examinees.forEach(function (e, i) { if (e.id === _focusExamineeId) idx = i; });
        var ex = examinees[idx];
        if (!ex) return '';
        _focusExamineeId = ex.id;
        saveFocus();

        var pairs = categories.map(function (c) {
            return { examineeId: ex.id, catKey: c.key };
        });

        var html = '<div class="focus-view" data-focus="student">';
        html += _focusNav({
            index: idx,
            items: examinees.map(function (e) {
                return { value: e.id, label: e.firstName + ' ' + e.lastName };
            }),
            graded: _gradedCount(pairs),
            total: categories.length
        });

        // The student being graded, kept visible above the categories.
        var rankColor = App.Utils.getRankColorClass(ex.targetRank || ex.rank);
        html += '<div class="focus-subject ' + rankColor + '">';
        if (ex.photoUrl) html += '<img src="' + ex.photoUrl + '" class="focus-subject-thumb" alt="">';
        html += '<div class="focus-row-titles">';
        html += '<a href="#/exam/' + currentExamId + '/examinee/' + ex.id + '" class="focus-subject-name">' +
            esc(ex.firstName + ' ' + ex.lastName) + '</a>';
        html += reqFlag(ex);
        html += '<span class="focus-row-sub">';
        if (ex.rank) html += esc(ex.rank);
        if (ex.targetRank && ex.targetRank !== ex.rank) html += ' → ' + esc(ex.targetRank);
        html += '</span>';
        html += prepSlot(ex);
        html += '</div>';
        html += '<button class="btn btn-sm export-rec-btn" data-id="' + ex.id + '" title="' +
            t('exportRecommendation') + '">&#128196;</button>';
        html += '</div>';

        html += '<div class="focus-list">';
        categories.forEach(function (cat) {
            html += '<div class="focus-row">';
            html += '<div class="focus-row-head">';
            html += '<div class="focus-row-titles">';
            html += '<span class="focus-row-name">' + esc(cat[lang] || cat.key) + '</span>';
            html += '</div>';
            html += '</div>';
            html += _focusCell(ex, cat, ctx);
            html += '</div>';
        });
        html += '</div></div>';
        return html;
    }

    function bindViewSwitch() {
        document.querySelectorAll('.grade-view-seg').forEach(function (seg) {
            seg.addEventListener('click', function () {
                var next = seg.dataset.gradeview;
                if (next === getView()) return;
                // Leaving the grid abandons any column selection, since the focused
                // views have no checkboxes to keep it visible or actionable.
                if (next !== 'grid' && selectMode) {
                    selectMode = false;
                    selectedExamineeIds.clear();
                }
                setView(next);
                renderTable();
            });
        });
    }

    function bindFocusNav() {
        var view = getView();
        if (view === 'grid') return;
        var examinees = getSortedExaminees();
        var categories = examCategories();
        var list = view === 'category' ? categories : examinees;
        var currentId = view === 'category' ? _focusCatKey : _focusExamineeId;

        function idOf(item) { return view === 'category' ? item.key : item.id; }

        function goTo(id) {
            if (view === 'category') _focusCatKey = id;
            else _focusExamineeId = id;
            saveFocus();
            renderTable();
            // Back to the top: the point of stepping is to start the next
            // category or student from its first row, not mid-list.
            window.scrollTo(0, 0);
        }

        function step(delta) {
            var i = 0;
            list.forEach(function (item, n) { if (idOf(item) === currentId) i = n; });
            var target = list[i + delta];
            if (target) goTo(idOf(target));
        }

        var prev = document.getElementById('focus-prev');
        if (prev) prev.addEventListener('click', function () { step(-1); });
        var next = document.getElementById('focus-next');
        if (next) next.addEventListener('click', function () { step(1); });
        var sel = document.getElementById('focus-select');
        if (sel) sel.addEventListener('change', function () { goTo(sel.value); });
    }

    // Build and update the floating bulk-action bar in place — without re-rendering
    // the whole table, so the user's scroll position is preserved on every checkbox
    // toggle.
    function renderBulkBar() {
        var host = document.getElementById('bulk-action-bar-host');
        if (!host) return;
        var t = App.I18n.t;
        var lang = App.I18n.getLang();
        var categories = examCategories();
        var examinees = getSortedExaminees();

        if (!selectMode) { host.innerHTML = ''; return; }

        // Top-of-bar "Select all" line is always shown when select mode is on,
        // even with zero selected. Action buttons appear only once 1+ selected.
        var allCount = examinees.length;
        var selCount = selectedExamineeIds.size;
        var allChecked = (selCount > 0 && selCount === allCount);

        var html = '<div class="bulk-action-bar">';
        html += '<label class="bulk-selectall-label">';
        html += '<input type="checkbox" id="bulk-select-all"' + (allChecked ? ' checked' : '') + (selCount > 0 && !allChecked ? ' data-indeterminate="1"' : '') + '> ';
        html += t('selectAll');
        html += '</label>';
        html += '<span class="bulk-count">' + selCount + ' ' + t('selected') + '</span>';
        if (selCount > 0) {
            html += '<select id="bulk-category"><option value="">' + t('selectCategory') + '</option>';
            categories.forEach(function (c) {
                if (c.type === 'passfail') return;
                html += '<option value="' + c.key + '">' + App.Utils.escapeHtml(c[lang]) + '</option>';
            });
            html += '</select>';
            html += '<button class="comp-btn comp-v bulk-mark-btn" data-mark="v" title="' + t('competenceV') + '">✓</button>';
            html += '<button class="comp-btn comp-q bulk-mark-btn" data-mark="q" title="' + t('competenceQ') + '">?</button>';
            html += '<button class="comp-btn comp-x bulk-mark-btn" data-mark="x" title="' + t('competenceX') + '">✗</button>';
            html += '<button class="btn btn-sm btn-outline" id="btn-clear-selection">' + t('clearSelection') + '</button>';
        }
        html += '</div>';
        host.innerHTML = html;

        // Set indeterminate state (can't be set via attribute)
        var sa = document.getElementById('bulk-select-all');
        if (sa && sa.dataset.indeterminate) sa.indeterminate = true;

        // Wire bar handlers
        if (sa) {
            sa.addEventListener('change', function () {
                if (sa.checked) {
                    examinees.forEach(function (ex) { selectedExamineeIds.add(ex.id); });
                } else {
                    selectedExamineeIds.clear();
                }
                // Update each examinee header checkbox in place (no full re-render)
                document.querySelectorAll('.examinee-select-cb').forEach(function (cb) {
                    cb.checked = selectedExamineeIds.has(cb.dataset.id);
                });
                renderBulkBar();
            });
        }

        document.querySelectorAll('.bulk-mark-btn').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var catSel = document.getElementById('bulk-category');
                var catKey = catSel && catSel.value;
                if (!catKey) { if (catSel) catSel.focus(); return; }
                var mark = btn.dataset.mark;
                var t = App.I18n.t;
                selectedExamineeIds.forEach(function (exId) {
                    saveGrade(exId, catKey + '_mark', mark);
                    _patchLocalGrade(exId, catKey + '_mark', mark);
                });
                App.showToast(t('dataSaved'));
                // Update visible mark buttons for affected cells without full re-render
                selectedExamineeIds.forEach(function (exId) {
                    var cellSel = '.grade-cell[data-examinee="' + exId + '"][data-category="' + catKey + '"] .competence-marks';
                    var group = document.querySelector(cellSel);
                    if (!group) return;
                    group.querySelectorAll('.comp-btn').forEach(function (b) {
                        b.classList.toggle('active', b.dataset.mark === mark);
                    });
                });
            });
        });

        var clearSelBtn = document.getElementById('btn-clear-selection');
        if (clearSelBtn) {
            clearSelBtn.addEventListener('click', function () {
                selectedExamineeIds.clear();
                document.querySelectorAll('.examinee-select-cb').forEach(function (cb) { cb.checked = false; });
                renderBulkBar();
            });
        }
    }

    function renderGradeCell(examineeId, catKey, currentUserId, otherTrainers, trainerNames, cat) {
        var html = '';
        var t = App.I18n.t;
        var exGrades = cachedGrades[examineeId] || {};

        // Other trainers' notes and marks
        otherTrainers.forEach(function (tid) {
            var tGrades = exGrades[tid];
            var val = tGrades ? (tGrades[catKey] || '') : '';
            var mark = tGrades ? (tGrades[catKey + '_mark'] || '') : '';
            if (val || mark) {
                var name = (tGrades && tGrades.trainerName) || trainerNames[tid] || tid.slice(0, 6);
                html += '<div class="other-trainer-note">';
                html += '<span class="trainer-label">' + App.Utils.escapeHtml(name) + ':</span>';
                if (mark) html += '<span class="comp-badge comp-badge-' + mark + '">' + _markLabel(mark) + '</span> ';
                if (val) html += '<span class="trainer-text">' + App.Utils.escapeHtml(val) + '</span>';
                html += '</div>';
            }
        });

        // My competence mark buttons
        var myGrades = exGrades[currentUserId];
        var myMark = myGrades ? (myGrades[catKey + '_mark'] || '') : '';
        var myVal = myGrades ? (myGrades[catKey] || '') : '';
        var myDrawing = myGrades ? (myGrades[catKey + '_drawing'] || '') : '';
        var myMode = myGrades ? (myGrades[catKey + '_mode'] || 'text') : 'text';

        // Check draft overlay
        var draftData = App.Draft && App.Draft.isPrivate(currentExamId)
            ? (App.Draft.getDraft(currentExamId, currentUserId)[examineeId] || {})
            : {};
        if (draftData[catKey] !== undefined) myVal = draftData[catKey];
        if (draftData[catKey + '_mark'] !== undefined) myMark = draftData[catKey + '_mark'];
        if (draftData[catKey + '_drawing'] !== undefined) myDrawing = draftData[catKey + '_drawing'];
        if (draftData[catKey + '_mode'] !== undefined) myMode = draftData[catKey + '_mode'];

        if (!cat || !cat.hideMarks) {
            html += '<div class="competence-marks" data-examinee="' + examineeId + '" data-category="' + catKey + '">';
            html += '<button class="comp-btn comp-v' + (myMark === 'v' ? ' active' : '') + '" data-mark="v" title="' + t('competenceV') + '">✓</button>';
            html += '<button class="comp-btn comp-q' + (myMark === 'q' ? ' active' : '') + '" data-mark="q" title="' + t('competenceQ') + '">?</button>';
            html += '<button class="comp-btn comp-x' + (myMark === 'x' ? ' active' : '') + '" data-mark="x" title="' + t('competenceX') + '">✗</button>';
            html += '</div>';
        }

        html += renderFieldWithDrawing({
            mode: myMode,
            text: myVal,
            drawing: myDrawing,
            examineeId: examineeId,
            catKey: catKey,
            textareaClass: 'grade-textarea',
            placeholder: t('enterNotes')
        });

        return html;
    }

    // Renders a text-or-drawing field with a pen toggle button.
    // opts: { mode, text, drawing, examineeId, catKey, textareaClass, placeholder, fieldKey }
    // For grade cells, pass examineeId+catKey. For general remarks, pass fieldKey instead.
    function renderFieldWithDrawing(opts) {
        var t = App.I18n.t;
        var isDraw = opts.mode === 'draw';
        var dataAttrs = '';
        if (opts.examineeId) dataAttrs = ' data-examinee="' + opts.examineeId + '" data-category="' + opts.catKey + '"';
        else if (opts.fieldKey) dataAttrs = ' data-field-key="' + opts.fieldKey + '"';

        var html = '<div class="field-with-drawing"' + dataAttrs + '>';
        html += '<div class="field-with-drawing-row">';
        if (isDraw && opts.drawing) {
            html += '<img src="' + opts.drawing + '" class="drawing-thumbnail"' + dataAttrs + ' title="' + t('switchToText') + '" alt="drawing">';
        } else {
            html += '<textarea class="' + (opts.textareaClass || 'grade-textarea') + '"' + dataAttrs + ' placeholder="' + (opts.placeholder || '') + '">' + App.Utils.escapeHtml(opts.text || '') + '</textarea>';
        }
        html += '<button class="pen-toggle-btn' + (isDraw ? ' active' : '') + '"' + dataAttrs + ' title="' + (isDraw ? t('switchToText') : t('switchToDraw')) + '" type="button">✏</button>';
        html += '</div>';
        html += '</div>';
        return html;
    }

    function _markLabel(mark) {
        var t = App.I18n.t;
        if (mark === 'v') return '✓ ' + t('competenceV');
        if (mark === 'q') return '? ' + t('competenceQ');
        if (mark === 'x') return '✗ ' + t('competenceX');
        return mark;
    }

    function renderPassFailCell(examineeId, catKey, currentUserId, otherTrainers, trainerNames) {
        var html = '';
        var exGrades = cachedGrades[examineeId] || {};
        var t = App.I18n.t;

        // Show other trainers' decisions
        otherTrainers.forEach(function (tid) {
            var tGrades = exGrades[tid];
            var val = tGrades ? (tGrades[catKey] || '') : '';
            if (val) {
                var name = (tGrades && tGrades.trainerName) || trainerNames[tid] || tid.slice(0, 6);
                var isConditional = val.indexOf('conditional:') === 0;
                var cls, label;
                if (isConditional) {
                    cls = 'conditional-badge';
                } else {
                    cls = val === 'pass' ? 'pass-badge' : val === 'fail' ? 'fail-badge' : '';
                }
                label = verdictLabel(val);
                html += '<div class="other-trainer-note">';
                html += '<span class="trainer-label">' + App.Utils.escapeHtml(name) + ':</span>';
                html += '<span class="' + cls + '">' + label + '</span>';
                if (isConditional) {
                    var cond = val.substring(12);
                    if (cond) html += '<div class="condition-text">' + App.Utils.escapeHtml(cond) + '</div>';
                }
                html += '</div>';
            }
        });

        // Current user's selection
        var myGrades = exGrades[currentUserId];
        var myVal = myGrades ? (myGrades[catKey] || '') : '';
        var myNewRank = myGrades ? (myGrades[catKey + '_newRank'] || '') : '';
        var isMyConditional = myVal.indexOf('conditional:') === 0;
        var myConditionText = isMyConditional ? myVal.substring(12) : '';
        // A prep session promotes nobody, so it never asks for a new rank.
        var showNewRank = !isPrep() && (myVal === 'pass' || isMyConditional);

        html += '<div class="passfail-selector" data-examinee="' + examineeId + '" data-category="' + catKey + '">';
        html += '<button class="pf-btn pf-pass' + (myVal === 'pass' ? ' active' : '') + '" data-value="pass">' + verdictLabel('pass') + '</button>';
        html += '<button class="pf-btn pf-fail' + (myVal === 'fail' ? ' active' : '') + '" data-value="fail">' + verdictLabel('fail') + '</button>';
        html += '<button class="pf-btn pf-conditional' + (isMyConditional ? ' active' : '') + '" data-value="conditional">' + verdictLabel('conditional:') + '</button>';
        html += '</div>';

        // Condition input (text or drawing). Wrapped so we can hide it together when not conditional.
        var myCondDrawing = myGrades ? (myGrades[catKey + '_drawing'] || '') : '';
        var myCondMode = myGrades ? (myGrades[catKey + '_mode'] || 'text') : 'text';
        html += '<div class="condition-wrapper' + (isMyConditional ? '' : ' hidden') + '" data-examinee="' + examineeId + '" data-category="' + catKey + '">';
        var isDraw = myCondMode === 'draw';
        html += '<div class="field-with-drawing-row">';
        if (isDraw && myCondDrawing) {
            html += '<img src="' + myCondDrawing + '" class="drawing-thumbnail" data-examinee="' + examineeId + '" data-category="' + catKey + '" title="' + t('switchToText') + '" alt="condition drawing">';
        } else {
            html += '<textarea class="condition-input" data-examinee="' + examineeId + '" data-category="' + catKey + '" placeholder="' + t('enterCondition') + '">' + App.Utils.escapeHtml(myConditionText) + '</textarea>';
        }
        html += '<button class="pen-toggle-btn' + (isDraw ? ' active' : '') + '" data-examinee="' + examineeId + '" data-category="' + catKey + '" data-passfail="1" title="' + (isDraw ? t('switchToText') : t('switchToDraw')) + '" type="button">✏</button>';
        html += '</div></div>';

        // New rank dropdown — visible only when pass or conditional is active
        if (isPrep()) return html;
        html += '<div class="newrank-wrapper' + (showNewRank ? '' : ' hidden') + '" data-examinee="' + examineeId + '" data-category="' + catKey + '">';
        html += '<label class="newrank-label">' + t('newRank') + '</label>';
        html += '<select class="newrank-select">';
        html += '<option value=""></option>';
        // Exam's own belt ladders first; the others stay available below them.
        App.Utils.rankGroupsOrdered(
            cachedExam && (cachedExam.beltSystems || cachedExam.beltSystem)
        ).forEach(function (group) {
            html += '<optgroup label="' + App.Utils.escapeHtml(group.label) + '">';
            group.ranks.forEach(function (rank) {
                html += '<option value="' + App.Utils.escapeHtml(rank) + '"' + (myNewRank === rank ? ' selected' : '') + '>' + App.Utils.escapeHtml(rank) + '</option>';
            });
            html += '</optgroup>';
        });
        html += '</select>';
        html += '</div>';

        return html;
    }

    function updateGradeCells() {
        var currentUserId = App.Auth.getUserId();
        var trainerNames = (cachedExam && cachedExam.trainerNames) || {};
        var trainerIds = (cachedExam && cachedExam.trainerIds) || [];
        var otherTrainers = trainerIds.filter(function (id) { return id !== currentUserId; });

        document.querySelectorAll('.grade-cell').forEach(function (cell) {
            var exId = cell.dataset.examinee;
            var catKey = cell.dataset.category;
            if (!exId || !catKey) return;

            var existingNotes = cell.querySelectorAll('.other-trainer-note');
            existingNotes.forEach(function (n) { n.remove(); });

            var exGrades = cachedGrades[exId] || {};
            var textarea = cell.querySelector('.grade-textarea');
            var pfSelector = cell.querySelector('.passfail-selector');

            otherTrainers.forEach(function (tid) {
                var tGrades = exGrades[tid];
                var val = tGrades ? (tGrades[catKey] || '') : '';
                if (val) {
                    var name = (tGrades && tGrades.trainerName) || trainerNames[tid] || tid.slice(0, 6);
                    var noteDiv = document.createElement('div');
                    noteDiv.className = 'other-trainer-note';
                    if (catKey === 'rank_approval') {
                        var isConditional = val.indexOf('conditional:') === 0;
                        var cls, label;
                        if (isConditional) {
                            cls = 'conditional-badge';
                        } else {
                            cls = val === 'pass' ? 'pass-badge' : val === 'fail' ? 'fail-badge' : '';
                        }
                        label = verdictLabel(val);
                        noteDiv.innerHTML = '<span class="trainer-label">' + App.Utils.escapeHtml(name) + ':</span><span class="' + cls + '">' + label + '</span>';
                        if (isConditional) {
                            var cond = val.substring(12);
                            if (cond) noteDiv.innerHTML += '<div class="condition-text">' + App.Utils.escapeHtml(cond) + '</div>';
                        }
                    } else {
                        noteDiv.innerHTML = '<span class="trainer-label">' + App.Utils.escapeHtml(name) + ':</span><span class="trainer-text">' + App.Utils.escapeHtml(val) + '</span>';
                    }
                    cell.insertBefore(noteDiv, textarea || pfSelector);
                }
            });

            // Update my textarea (skip if focused — don't interrupt typing)
            var myGrades = exGrades[currentUserId];
            if (textarea && document.activeElement !== textarea) {
                var myVal = myGrades ? (myGrades[catKey] || '') : '';
                // Don't overwrite if we're in draft mode (local value takes precedence)
                if (!App.Draft.isPrivate(currentExamId) && textarea.value !== myVal) {
                    textarea.value = myVal;
                }
            }

            // Update my competence mark buttons
            var markGroup = cell.querySelector('.competence-marks');
            if (markGroup) {
                var myMark = myGrades ? (myGrades[catKey + '_mark'] || '') : '';
                markGroup.querySelectorAll('.comp-btn').forEach(function (btn) {
                    btn.classList.toggle('active', btn.dataset.mark === myMark);
                });
            }
        });
    }

    function getSortedExaminees() {
        return Object.values(cachedExaminees).sort(function (a, b) {
            return (a.order || 0) - (b.order || 0);
        });
    }

    function autoResizeTextareas() {
        document.querySelectorAll('.grade-textarea').forEach(function (ta) {
            ta.style.height = 'auto';
            ta.style.height = Math.max(60, ta.scrollHeight) + 'px';
        });
    }

    // --- Drag & Drop ---

    function bindDragDrop() {
        // Examinee header drag
        document.querySelectorAll('.examinee-header[draggable]').forEach(function (el) {
            el.addEventListener('dragstart', function (e) {
                dragType = 'examinee';
                dragSrcEl = el;
                el.classList.add('dragging');
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', el.dataset.id);
            });
            el.addEventListener('dragover', function (e) {
                if (dragType !== 'examinee') return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                el.classList.add('drag-over');
            });
            el.addEventListener('dragleave', function () {
                el.classList.remove('drag-over');
            });
            el.addEventListener('drop', async function (e) {
                e.preventDefault();
                el.classList.remove('drag-over');
                if (dragType !== 'examinee' || dragSrcEl === el) return;
                var fromId = dragSrcEl.dataset.id;
                var toId = el.dataset.id;
                await reorderExaminees(fromId, toId);
            });
            el.addEventListener('dragend', function () {
                el.classList.remove('dragging');
                document.querySelectorAll('.drag-over').forEach(function (x) { x.classList.remove('drag-over'); });
            });
        });

    }

    async function reorderExaminees(fromId, toId) {
        var examinees = getSortedExaminees();
        var fromIdx = examinees.findIndex(function (e) { return e.id === fromId; });
        var toIdx = examinees.findIndex(function (e) { return e.id === toId; });
        if (fromIdx === -1 || toIdx === -1) return;

        var item = examinees.splice(fromIdx, 1)[0];
        examinees.splice(toIdx, 0, item);

        await applyExamineeOrder(examinees.map(function (e) { return e.id; }));
    }

    async function applyExamineeOrder(idsInOrder) {
        for (var i = 0; i < idsInOrder.length; i++) {
            var ex = cachedExaminees[idsInOrder[i]];
            if (!ex) continue;
            if (ex.order !== i) {
                ex.order = i;
                await App.Storage.updateExaminee(currentExamId, idsInOrder[i], { order: i });
            }
        }
    }

    // Build a rank → index map. Lower index = lower rank. Unranked students get Infinity.
    // Tier ordering: adults > kids 10+ > kids under 10. RANK_GROUPS is stored in display
    // order (adults first for the UI dropdown), so we iterate in REVERSE so kids<10 get
    // the lowest indices and adults get the highest — adult dan 4 ends up as the top rank.
    // For duplicate names (e.g. "לבנה" in both kids groups), first match wins — which
    // under the reversed iteration is kids<10. Acceptable for a rare edge case.
    function getRankIndexMap() {
        var map = {};
        var idx = 0;
        var groups = (App.Utils.RANK_GROUPS || []).slice().reverse();
        groups.forEach(function (group) {
            group.ranks.forEach(function (rank) {
                if (!(rank in map)) map[rank] = idx;
                idx++;
            });
        });
        return map;
    }

    async function sortExamineesByKey(key, direction) {
        var list = getSortedExaminees();
        var rankMap = key === 'rank' ? getRankIndexMap() : null;
        var desc = direction === 'desc';
        list.sort(function (a, b) {
            var av, bv;
            if (key === 'firstName') {
                av = (a.firstName || '').trim();
                bv = (b.firstName || '').trim();
            } else if (key === 'lastName') {
                av = (a.lastName || '').trim();
                bv = (b.lastName || '').trim();
            } else if (key === 'rank') {
                av = rankMap[a.rank];
                bv = rankMap[b.rank];
                // Unranked always sorted last, regardless of direction
                if (av === undefined && bv === undefined) return 0;
                if (av === undefined) return 1;
                if (bv === undefined) return -1;
                return desc ? (bv - av) : (av - bv);
            }
            // Empty strings always last, regardless of direction
            if (!av && !bv) return 0;
            if (!av) return 1;
            if (!bv) return -1;
            var cmp = av.localeCompare(bv, 'he');
            return desc ? -cmp : cmp;
        });
        await applyExamineeOrder(list.map(function (e) { return e.id; }));
    }

    // Publishes this exam's examinees into the public studentDirectory so they can
    // self-identify on a future exam's invite page. Resolves each student's current
    // rank from this exam's recorded result, so run it AFTER grading is finished.
    // Also serves as the one-time backfill for exams predating the directory.
    async function syncStudentDirectory() {
        var t = App.I18n.t;
        App.showToast(t('directorySyncing'));
        try {
            var res = await App.Storage.syncStudentDirectoryForExam(currentExamId);
            var msg = t('directorySynced') + ' (' + res.synced + '/' + res.total + ')';
            // Students with no birthdate cannot be keyed, so they will never be
            // recognised as returning. Said on screen, not just logged, because the
            // fix is the trainer filling those dates in.
            if (res.noDob) msg += ' · ' + res.noDob + ' ' + t('directoryNoDob');
            App.showToast(msg);
        } catch (err) {
            console.error('directory sync failed:', err);
            if (err && err.code === 'permission-denied') {
                // Shown every time here: unlike the automatic syncs, this is the
                // trainer asking directly and must always get an answer.
                App.showToast(t('directoryRuleMissing'));
            } else {
                App.showToast(t('error') + ': ' + err.message);
            }
        }
    }

    function showExportModal() {
        var t = App.I18n.t;
        var modalContainer = document.getElementById('modal-container');
        var html = '<div class="modal-overlay" id="export-overlay"><div class="modal">';
        html += '<h2>' + t('export') + '</h2>';
        html += '<div class="sort-options">';
        html += '<button class="btn btn-outline btn-block" id="btn-export-excel">' + t('exportToExcel') + '</button>';
        html += '<button class="btn btn-outline btn-block" id="btn-export-csv">' + t('exportToCsv') + '</button>';
        html += '<button class="btn btn-outline btn-block" id="btn-export-json">' + t('exportJson') + '</button>';
        html += '</div>';
        html += '<div class="modal-actions">';
        html += '<button class="btn btn-outline" id="btn-close-export">' + t('cancel') + '</button>';
        html += '</div></div></div>';
        modalContainer.innerHTML = html;

        document.getElementById('btn-export-excel').addEventListener('click', async function () {
            modalContainer.innerHTML = '';
            try { await App.Storage.exportExamineesToExcel(currentExamId); }
            catch (err) { alert(t('error') + ': ' + (err.message || err)); }
        });
        document.getElementById('btn-export-csv').addEventListener('click', async function () {
            modalContainer.innerHTML = '';
            try { await App.Storage.exportExamineesToCsv(currentExamId); }
            catch (err) { alert(t('error') + ': ' + (err.message || err)); }
        });
        document.getElementById('btn-export-json').addEventListener('click', function () {
            modalContainer.innerHTML = '';
            App.Storage.exportExam(currentExamId);
        });
        document.getElementById('btn-close-export').addEventListener('click', function () { modalContainer.innerHTML = ''; });
        document.getElementById('export-overlay').addEventListener('click', function (e) { if (e.target === this) modalContainer.innerHTML = ''; });
    }

    function showSortModal() {
        var t = App.I18n.t;
        var modalContainer = document.getElementById('modal-container');
        var html = '<div class="modal-overlay" id="sort-overlay"><div class="modal">';
        html += '<h2>' + t('sortExaminees') + '</h2>';
        html += '<div class="sort-options">';
        html += '<button class="btn btn-outline btn-block sort-opt-btn" data-key="firstName" data-dir="asc">' + t('sortByFirstName') + '</button>';
        html += '<button class="btn btn-outline btn-block sort-opt-btn" data-key="lastName" data-dir="asc">' + t('sortByLastName') + '</button>';
        html += '<button class="btn btn-outline btn-block sort-opt-btn" data-key="rank" data-dir="asc">' + t('sortByRankAsc') + '</button>';
        html += '<button class="btn btn-outline btn-block sort-opt-btn" data-key="rank" data-dir="desc">' + t('sortByRankDesc') + '</button>';
        html += '</div>';
        html += '<div class="modal-actions">';
        html += '<button class="btn btn-outline" id="btn-close-sort">' + t('cancel') + '</button>';
        html += '</div></div></div>';
        modalContainer.innerHTML = html;

        document.querySelectorAll('.sort-opt-btn').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                modalContainer.innerHTML = '';
                await sortExamineesByKey(btn.dataset.key, btn.dataset.dir);
                renderTable();
            });
        });
        document.getElementById('btn-close-sort').addEventListener('click', function () { modalContainer.innerHTML = ''; });
        document.getElementById('sort-overlay').addEventListener('click', function (e) { if (e.target === this) modalContainer.innerHTML = ''; });
    }

    async function reorderCategories(fromKey, toKey) {
        var order = categoryOrder.slice();
        var fromIdx = order.indexOf(fromKey);
        var toIdx = order.indexOf(toKey);
        if (fromIdx === -1 || toIdx === -1) return;

        var item = order.splice(fromIdx, 1)[0];
        order.splice(toIdx, 0, item);
        categoryOrder = order;
        await App.Storage.updateCategoryOrder(currentExamId, order);
        renderTable();
    }

    // --- Recommendation Export ---

    function exportRecommendation(examineeId) {
        var t = App.I18n.t;
        var lang = App.I18n.getLang();
        var ex = cachedExaminees[examineeId];
        if (!ex) return;

        var exam = cachedExam;
        var categories = examCategories();
        var exGrades = cachedGrades[examineeId] || {};
        var trainerNames = exam.trainerNames || {};
        var dir = lang === 'he' ? 'rtl' : 'ltr';
        // A prep session gets a training summary, not a rank recommendation.
        var docTitle = isPrep() ? t('prepSummaryTitle') : t('exportRecommendation');

        var html = '<!DOCTYPE html><html lang="' + lang + '" dir="' + dir + '"><head>';
        html += '<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">';
        html += '<title>' + docTitle + ' - ' + App.Utils.escapeHtml(ex.firstName + ' ' + ex.lastName) + '</title>';
        html += '<style>';
        html += 'body { font-family: "Segoe UI", Tahoma, Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 24px; color: #212121; direction: ' + dir + '; }';
        html += 'h1 { color: #1a237e; border-bottom: 2px solid #1a237e; padding-bottom: 8px; font-size: 1.5rem; }';
        html += 'h2 { color: #3949ab; font-size: 1.1rem; margin-top: 20px; }';
        html += '.info { display: flex; flex-wrap: wrap; gap: 16px; margin: 16px 0; padding: 16px; background: #f5f5f5; border-radius: 8px; }';
        html += '.info-item { flex: 1; min-width: 150px; } .info-label { font-weight: 600; color: #757575; font-size: 0.85rem; } .info-value { font-size: 1rem; }';
        html += '.category { margin: 12px 0; padding: 12px; border: 1px solid #e0e0e0; border-radius: 6px; }';
        html += '.cat-name { font-weight: 700; color: #1a237e; margin-bottom: 6px; }';
        html += '.trainer-note { margin: 4px 0; padding: 4px 8px; background: #f0f0f5; border-radius: 4px; font-size: 0.9rem; }';
        html += '.rec-drawing { display: block; max-width: 100%; max-height: 240px; height: auto; border: 1px solid #e0e0e0; border-radius: 4px; background: #fff; margin: 4px 0; }';
        html += '.trainer-name { font-weight: 600; color: #3949ab; }';
        html += '.pass-badge { color: #2e7d32; font-weight: 700; } .fail-badge { color: #c62828; font-weight: 700; } .conditional-badge { color: #e65100; font-weight: 700; }';
        html += '.prep-verdict { margin: 16px 0; padding: 14px 16px; border-radius: 8px; font-size: 1.1rem; font-weight: 700; border: 2px solid #c5cae9; background: #e8eaf6; }';
        html += '.prep-verdict-recommended { border-color: #a5d6a7; background: #e8f5e9; color: #2e7d32; } .prep-verdict-conditional { border-color: #ffcc80; background: #fff3e0; color: #e65100; } .prep-verdict-notyet { border-color: #ef9a9a; background: #ffebee; color: #c62828; }';
        html += '.footer { margin-top: 32px; text-align: center; color: #757575; font-size: 0.8rem; }';
        html += '@media print { body { padding: 0; } }';
        html += '</style></head><body>';

        html += '<h1>' + docTitle + '</h1>';

        // Examinee info
        html += '<div class="info">';
        html += '<div class="info-item"><div class="info-label">' + t('fullName') + '</div><div class="info-value">' + App.Utils.escapeHtml(ex.firstName + ' ' + ex.lastName) + '</div></div>';
        if (ex.rank) html += '<div class="info-item"><div class="info-label">' + t('rank') + '</div><div class="info-value">' + App.Utils.escapeHtml(ex.rank) + '</div></div>';
        if (ex.club) html += '<div class="info-item"><div class="info-label">' + t('club') + '</div><div class="info-value">' + App.Utils.escapeHtml(ex.club) + '</div></div>';
        var beltDisplay = Array.isArray(ex.beltTrainings) ? ex.beltTrainings.length : ex.beltTrainings;
        if (beltDisplay) html += '<div class="info-item"><div class="info-label">' + t('beltTrainings') + '</div><div class="info-value">' + App.Utils.escapeHtml(String(beltDisplay)) + '</div></div>';
        if (ex.gasshukuCount) html += '<div class="info-item"><div class="info-label">' + t('gasshukuCount') + '</div><div class="info-value">' + App.Utils.escapeHtml(String(ex.gasshukuCount)) + '</div></div>';
        if (ex.examPayment) {
            var payLabel = ex.examPayment === 'paid' ? t('paid') : ex.examPayment === 'unpaid' ? t('unpaid') : ex.examPayment === 'exempt' ? t('exempt') : ex.examPayment;
            html += '<div class="info-item"><div class="info-label">' + t('examPayment') + '</div><div class="info-value">' + payLabel + '</div></div>';
        }
        if (ex.formSubmitted) {
            var formLabel = ex.formSubmitted === 'submitted' ? t('submitted') : t('notSubmitted');
            html += '<div class="info-item"><div class="info-label">' + t('formSubmitted') + '</div><div class="info-value">' + formLabel + '</div></div>';
        }
        if (ex.theoryExamGrade) html += '<div class="info-item"><div class="info-label">' + t('theoryExamGrade') + '</div><div class="info-value">' + App.Utils.escapeHtml(String(ex.theoryExamGrade)) + '</div></div>';
        html += '<div class="info-item"><div class="info-label">' + t('examName') + '</div><div class="info-value">' + App.Utils.escapeHtml(exam.name) + '</div></div>';
        if (exam.date) html += '<div class="info-item"><div class="info-label">' + t('examDate') + '</div><div class="info-value">' + App.Utils.formatDate(exam.date) + '</div></div>';
        html += '</div>';

        // The bottom line first: should they sit the rank exam?
        if (isPrep()) {
            var pv = App.Utils.prepVerdict(Object.values(exGrades));
            if (pv !== 'none') {
                html += '<div class="prep-verdict prep-verdict-' + pv + '">' +
                    t('prepRecommendationCat') + ': ' + t('prepVerdict_' + pv) + '</div>';
            }
        }

        // Grades by category
        html += '<h2>' + t('examNotes') + '</h2>';
        categories.forEach(function (cat) {
            var hasContent = false;
            var catHtml = '<div class="category"><div class="cat-name">' + cat[lang] + '</div>';

            // All trainers' notes (anonymous — no trainer names)
            var allTrainerIds = exam.trainerIds || [];
            allTrainerIds.forEach(function (tid) {
                var tGrades = exGrades[tid];
                var val = tGrades ? (tGrades[cat.key] || '') : '';
                var tDrawing = tGrades ? (tGrades[cat.key + '_drawing'] || '') : '';
                var tMode = tGrades ? (tGrades[cat.key + '_mode'] || 'text') : 'text';
                var hasDrawing = tMode === 'draw' && tDrawing;
                if (val || hasDrawing) {
                    hasContent = true;
                    if (cat.type === 'passfail') {
                        var isConditional = val.indexOf('conditional:') === 0;
                        var label, cls;
                        if (isConditional) {
                            label = verdictLabel(val);
                            cls = 'conditional-badge';
                            var condition = val.substring(12);
                            catHtml += '<div class="trainer-note"><span class="' + cls + '">' + label + '</span>';
                            if (hasDrawing) {
                                catHtml += '<img src="' + tDrawing + '" class="rec-drawing" alt="">';
                            } else if (condition) {
                                catHtml += ' — ' + App.Utils.escapeHtml(condition);
                            }
                            catHtml += '</div>';
                        } else {
                            label = verdictLabel(val);
                            cls = val === 'pass' ? 'pass-badge' : 'fail-badge';
                            catHtml += '<div class="trainer-note"><span class="' + cls + '">' + label + '</span></div>';
                        }
                    } else {
                        var mark = tGrades ? (tGrades[cat.key + '_mark'] || '') : '';
                        var markHtml = (mark && !cat.hideMarks)
                            ? '<span style="font-weight:700;color:' + (mark === 'v' ? '#2e7d32' : mark === 'q' ? '#e65100' : '#c62828') + '">' +
                              (mark === 'v' ? '✓' : mark === 'q' ? '?' : '✗') + '</span> '
                            : '';
                        if (hasDrawing) {
                            catHtml += '<div class="trainer-note">' + markHtml + '<img src="' + tDrawing + '" class="rec-drawing" alt=""></div>';
                        } else {
                            catHtml += '<div class="trainer-note">' + markHtml + App.Utils.escapeHtml(val) + '</div>';
                        }
                    }
                }
            });

            catHtml += '</div>';
            if (hasContent) html += catHtml;
        });

        html += '<div class="footer">' + t('generatedOn') + ' ' + new Date().toLocaleDateString(lang === 'he' ? 'he-IL' : 'en-US') + '</div>';
        html += '</body></html>';

        // Open in new window for printing
        var win = window.open('', '_blank');
        win.document.write(html);
        win.document.close();
    }

    // Wires a button → dropdown menu pair. Toggles open class, handles click-outside,
    // and dispatches data-action on menu-item click to the supplied callback.
    function bindMenuDropdown(triggerId, menuId, onAction, opts) {
        var trigger = document.getElementById(triggerId);
        var menu = document.getElementById(menuId);
        if (!trigger || !menu) return;
        var fixed = opts && opts.fixed;
        // Remember menu's original DOM position so we can restore it on close.
        var origParent = menu.parentNode;
        var origNext = menu.nextSibling;

        function reposition() {
            var rect = trigger.getBoundingClientRect();
            menu.style.top = (rect.bottom + 4) + 'px';
            menu.style.right = (window.innerWidth - rect.right) + 'px';
            menu.style.left = 'auto';
            menu.style.insetInlineEnd = 'auto';
        }
        function onScrollOrResize() { close(); }
        function close() {
            menu.classList.remove('open');
            document.removeEventListener('click', outsideHandler, true);
            if (fixed) {
                window.removeEventListener('scroll', onScrollOrResize, true);
                window.removeEventListener('resize', onScrollOrResize);
                // Restore menu to its original parent so future opens reuse the same node.
                if (origParent && menu.parentNode !== origParent) {
                    origParent.insertBefore(menu, origNext);
                }
            }
        }
        function outsideHandler(e) {
            if (!menu.contains(e.target) && e.target !== trigger) close();
        }
        trigger.addEventListener('click', function (e) {
            e.stopPropagation();
            var wasOpen = menu.classList.contains('open');
            // Close any other open menus first
            document.querySelectorAll('.menu-dropdown.open').forEach(function (m) { m.classList.remove('open'); });
            if (!wasOpen) {
                if (fixed) {
                    // Portal menu to <body> so it escapes any sticky/overflow stacking context.
                    if (menu.parentNode !== document.body) {
                        document.body.appendChild(menu);
                    }
                    reposition();
                    window.addEventListener('scroll', onScrollOrResize, true);
                    window.addEventListener('resize', onScrollOrResize);
                }
                menu.classList.add('open');
                setTimeout(function () { document.addEventListener('click', outsideHandler, true); }, 0);
            }
        });
        menu.querySelectorAll('.menu-item').forEach(function (item) {
            item.addEventListener('click', function (e) {
                e.stopPropagation();
                close();
                onAction(item.dataset.action);
            });
        });
    }

    // Opens the drawing canvas for a grade cell (or conditional input).
    // The trigger element carries data-examinee and data-category attrs.
    async function openCellDrawingCanvas(triggerEl) {
        var t = App.I18n.t;
        var examineeId = triggerEl.dataset.examinee;
        var catKey = triggerEl.dataset.category;
        var isPassFail = triggerEl.dataset.passfail === '1';
        if (!examineeId || !catKey) return;

        var exGrades = cachedGrades[examineeId] || {};
        var myGrades = exGrades[App.Auth.getUserId()];
        var existingDrawing = myGrades ? (myGrades[catKey + '_drawing'] || '') : '';
        // Draft overlay
        var draftData = App.Draft && App.Draft.isPrivate(currentExamId)
            ? (App.Draft.getDraft(currentExamId, App.Auth.getUserId())[examineeId] || {})
            : {};
        if (draftData[catKey + '_drawing'] !== undefined) existingDrawing = draftData[catKey + '_drawing'];

        var result = await App.Drawing.openCanvas({
            initialDataUrl: existingDrawing,
            title: t('drawMode')
        });
        if (result.action !== 'save') {
            // If user cancelled, still allow them to "remove" drawing if they had one
            // by leaving as text mode (only if no drawing saved). For now: just close.
            // BUT: if they tapped pen icon for first time and cancelled, mode should stay 'text'.
            return;
        }
        // Save drawing + mode → grade doc (or draft)
        saveGrade(examineeId, catKey + '_drawing', result.dataUrl);
        saveGrade(examineeId, catKey + '_mode', 'draw');
        // For passfail conditional cells: ensure the value carries the conditional prefix
        if (isPassFail) {
            var existingVal = myGrades ? (myGrades[catKey] || '') : '';
            if (existingVal.indexOf('conditional:') !== 0) {
                saveGrade(examineeId, catKey, 'conditional:');
            }
        }
        // Update local cache so renderTable shows the new drawing immediately
        _patchLocalGrade(examineeId, catKey + '_drawing', result.dataUrl);
        _patchLocalGrade(examineeId, catKey + '_mode', 'draw');
        renderTable();
    }

    // Toggle from drawing back to text mode (used by pen icon while in draw mode).
    function switchFieldToText(examineeId, catKey) {
        saveGrade(examineeId, catKey + '_mode', 'text');
        _patchLocalGrade(examineeId, catKey + '_mode', 'text');
        renderTable();
    }

    // Updates the in-memory cachedGrades so renderTable reflects a save before the
    // Firestore subscription fires (or for draft writes which never round-trip).
    function _patchLocalGrade(examineeId, field, value) {
        var userId = App.Auth.getUserId();
        if (!cachedGrades[examineeId]) cachedGrades[examineeId] = {};
        if (!cachedGrades[examineeId][userId]) cachedGrades[examineeId][userId] = { trainerId: userId };
        cachedGrades[examineeId][userId][field] = value;
    }

    // --- Ghost-text autocomplete on grade textareas ---

    var _autocompleteAttached = new WeakSet(); // textareas already wired
    var _autocompleteBuildStarted = false;

    function attachAutocompleteWhenReady() {
        if (!App.Autocomplete) return;
        if (!_autocompleteBuildStarted) {
            _autocompleteBuildStarted = true;
            // Kick off the index build in the background (lazy on first table render).
            App.Autocomplete.buildIndex().then(function () {
                _attachToAllTextareas();
            });
        } else if (App.Autocomplete.isBuilt()) {
            _attachToAllTextareas();
        }
    }

    function _attachToAllTextareas() {
        document.querySelectorAll('.grade-textarea, .condition-input').forEach(function (ta) {
            if (_autocompleteAttached.has(ta)) return;
            if (!ta.dataset.examinee || !ta.dataset.category) return;
            _attachGhost(ta, ta.dataset.category);
            _autocompleteAttached.add(ta);
        });
    }

    function _attachGhost(textarea, catKey) {
        // Wrap the textarea in .textarea-with-ghost; overlay a mirror div behind it.
        if (textarea.parentNode.classList && textarea.parentNode.classList.contains('textarea-with-ghost')) {
            return; // already wrapped
        }
        var wrap = document.createElement('div');
        wrap.className = 'textarea-with-ghost';
        textarea.parentNode.insertBefore(wrap, textarea);
        wrap.appendChild(textarea);

        var ghost = document.createElement('div');
        ghost.className = 'textarea-ghost';
        wrap.appendChild(ghost);

        function syncStyle() {
            var cs = window.getComputedStyle(textarea);
            ghost.style.font = cs.font;
            ghost.style.lineHeight = cs.lineHeight;
            ghost.style.padding = cs.padding;
            ghost.style.borderWidth = cs.borderWidth;
            ghost.style.borderStyle = 'solid';
            ghost.style.borderColor = 'transparent';
            ghost.style.boxSizing = cs.boxSizing;
            ghost.style.direction = cs.direction;
            ghost.style.textAlign = cs.textAlign;
            ghost.style.width = textarea.offsetWidth + 'px';
            ghost.style.height = textarea.offsetHeight + 'px';
        }

        function update() {
            syncStyle();
            var val = textarea.value;
            if (!App.Autocomplete || !App.Autocomplete.isBuilt()) {
                ghost.innerHTML = '';
                delete textarea.dataset.ghost;
                return;
            }
            var s = App.Autocomplete.suggest(catKey, val);
            if (!s) {
                ghost.innerHTML = '';
                delete textarea.dataset.ghost;
                return;
            }
            // Render: full value as transparent text, then the completion in a muted span.
            ghost.innerHTML = App.Utils.escapeHtml(val) +
                '<span class="ghost-completion">' + App.Utils.escapeHtml(s.completion) + '</span>';
            textarea.dataset.ghost = s.completion;
        }

        textarea.addEventListener('input', update);
        textarea.addEventListener('scroll', function () { ghost.scrollTop = textarea.scrollTop; });
        textarea.addEventListener('keydown', function (e) {
            if (e.key === 'Tab' && textarea.dataset.ghost) {
                e.preventDefault();
                textarea.value = textarea.value + textarea.dataset.ghost;
                textarea.dispatchEvent(new Event('input'));
            }
        });
        textarea.addEventListener('blur', function () { ghost.innerHTML = ''; });
        // Trigger initial render so existing content gets suggestions if applicable.
        update();
    }

    // --- Notes from the prep session, shown in the exam that follows it ---
    //
    // A student's prep record is found by the link written when they were
    // imported from the prep session or registered from it (prepRecordId), and
    // otherwise by name + birthdate in the latest prep session of the same
    // dojo+class. Loaded in the background after the table is up; each student
    // gets a chip with the recommendation that opens the full notes.

    var _prepExams = {};          // examId -> loaded exam | 'loading' | null (unavailable)
    var _groupPrepId = null;
    var _groupPrepChecked = false;

    function resetPrepState() {
        _prepExams = {};
        _groupPrepId = null;
        _groupPrepChecked = false;
    }

    function _loadedPrep(examId) {
        var e = _prepExams[examId];
        return e && typeof e === 'object' ? e : null;
    }

    // { exam, examineeId } for this student's prep record, or null.
    function prepRecordFor(ex) {
        if (isPrep() || !ex) return null;
        if (ex.prepRecordId) {
            var parts = String(ex.prepRecordId).split('__');
            var linked = _loadedPrep(parts[0]);
            if (linked && linked.examinees && linked.examinees[parts[1]]) {
                return { exam: linked, examineeId: parts[1] };
            }
        }
        var group = _groupPrepId && _loadedPrep(_groupPrepId);
        if (!group) return null;
        var U = App.Utils;
        var f = U.looseName(ex.firstName), l = U.looseName(ex.lastName), d = U.dobDigits(ex.dateOfBirth);
        if (!f || !l) return null;
        var ids = Object.keys(group.examinees || {});
        for (var i = 0; i < ids.length; i++) {
            var p = group.examinees[ids[i]];
            var pd = U.dobDigits(p.dateOfBirth);
            if (U.looseName(p.firstName) === f && U.looseName(p.lastName) === l && (!d || !pd || d === pd)) {
                return { exam: group, examineeId: ids[i] };
            }
        }
        return null;
    }

    // --- Exam requirements not met (gasshukus / black-belt events) ---

    function requirementLines(ex) {
        return App.Utils.requirementMessages(App.Utils.checkRequirements(ex, cachedExam && cachedExam.date));
    }

    // A warning button beside the student's name; tapping it lists what is missing.
    function reqFlag(ex) {
        var lines = requirementLines(ex);
        if (!lines.length) return '';
        return '<button type="button" class="req-flag" data-id="' + ex.id + '" title="' +
            App.Utils.escapeHtml(App.I18n.t('reqNotMet') + ': ' + lines.join(' · ')) + '">&#9888;</button>';
    }

    function showRequirementsModal(examineeId) {
        var t = App.I18n.t;
        var esc = App.Utils.escapeHtml;
        var ex = cachedExaminees[examineeId];
        if (!ex) return;
        var lines = requirementLines(ex);
        var html = '<div class="modal-overlay" id="req-overlay"><div class="modal">';
        html += '<h2>&#9888; ' + t('reqNotMet') + '</h2>';
        html += '<p class="prep-notes-source">' + esc((ex.firstName || '') + ' ' + (ex.lastName || '')) +
            (ex.rank ? ' · ' + esc(ex.rank) : '') + '</p>';
        html += '<ul class="req-list">';
        lines.forEach(function (l) { html += '<li>' + esc(l) + '</li>'; });
        html += '</ul>';
        html += '<p class="dup-help">' + t('reqHelp') + '</p>';
        html += '<div class="modal-actions">';
        html += '<button class="btn btn-outline" id="btn-req-open">' + t('examineeDetails') + '</button>';
        html += '<button class="btn btn-primary" id="btn-req-close">' + t('close') + '</button>';
        html += '</div></div></div>';
        var mc = document.getElementById('modal-container');
        mc.innerHTML = html;
        function close() { mc.innerHTML = ''; }
        document.getElementById('btn-req-close').addEventListener('click', close);
        document.getElementById('req-overlay').addEventListener('click', function (e) { if (e.target === this) close(); });
        document.getElementById('btn-req-open').addEventListener('click', function () {
            close();
            App.Router.navigate('#/exam/' + currentExamId + '/examinee/' + examineeId);
        });
    }

    function prepSlot(ex) {
        return isPrep() ? '' : '<span class="prep-chip-slot" data-id="' + ex.id + '"></span>';
    }

    // Fills the chip slots from whatever prep sessions are loaded so far. Cheap
    // and in place, so a background load never re-renders the grid under a
    // trainer who is typing.
    function fillPrepChips() {
        var t = App.I18n.t;
        document.querySelectorAll('.prep-chip-slot').forEach(function (slot) {
            var rec = prepRecordFor(cachedExaminees[slot.dataset.id]);
            if (!rec) { slot.innerHTML = ''; return; }
            var grades = Object.values((rec.exam.allGrades || {})[rec.examineeId] || {});
            var v = App.Utils.prepVerdict(grades);
            slot.innerHTML = '<button type="button" class="prep-chip prep-chip-' + v + '" title="' +
                App.Utils.escapeHtml(t('prepNotesTitle')) + '">' + t('prepChip') + ': ' +
                t('prepVerdict_' + v) + '</button>';
            slot.firstChild.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                showPrepNotesModal(slot.dataset.id);
            });
        });
    }

    async function ensurePrepLoaded() {
        if (!cachedExam || isPrep()) return;
        var examId = currentExamId;
        if (!_groupPrepChecked) {
            _groupPrepChecked = true;
            try {
                var g = await App.Storage.findPrepSessionFor(cachedExam);
                if (g) _groupPrepId = g.id;
            } catch (e) {
                console.warn('prep session lookup failed', e);
            }
            if (examId !== currentExamId) return;
        }
        var wanted = {};
        if (_groupPrepId) wanted[_groupPrepId] = true;
        Object.keys(cachedExaminees).forEach(function (id) {
            var link = cachedExaminees[id].prepRecordId;
            if (link) wanted[String(link).split('__')[0]] = true;
        });
        var toLoad = Object.keys(wanted).filter(function (id) { return !(id in _prepExams); });
        if (!toLoad.length) return;
        toLoad.forEach(function (id) { _prepExams[id] = 'loading'; });
        await Promise.all(toLoad.map(async function (id) {
            try {
                var e = await App.Storage.getExam(id);
                _prepExams[id] = e && App.Utils.isPrepExam(e) ? e : null;
            } catch (err) {
                // Typically: this trainer is not on that prep session.
                _prepExams[id] = null;
            }
        }));
        if (examId !== currentExamId) return;
        fillPrepChips();
    }

    function showPrepNotesModal(examineeId) {
        var t = App.I18n.t;
        var esc = App.Utils.escapeHtml;
        var lang = App.I18n.getLang();
        var ex = cachedExaminees[examineeId];
        var rec = prepRecordFor(ex);
        if (!rec) return;
        var pe = rec.exam;
        var byTrainer = (pe.allGrades || {})[rec.examineeId] || {};
        var names = pe.trainerNames || {};
        var v = App.Utils.prepVerdict(Object.values(byTrainer));
        var cats = App.Utils.getCategoriesOrdered(
            pe.categoryOrder || App.Utils.DEFAULT_CATEGORY_ORDER, pe.customCategories || {});

        var html = '<div class="modal-overlay" id="prep-notes-overlay"><div class="modal modal-wide prep-notes-modal">';
        html += '<h2>' + t('prepNotesTitle') + ' — ' + esc((ex.firstName || '') + ' ' + (ex.lastName || '')) + '</h2>';
        html += '<p class="prep-notes-source">' + esc(pe.name || '') + (pe.date ? ' · ' + App.Utils.formatDate(pe.date) : '') + '</p>';
        html += '<div class="prep-verdict-box prep-chip-' + v + '">' + t('prepRecommendationCat') + ': ' +
            t('prepVerdict_' + v) + '</div>';

        var any = false;
        cats.forEach(function (cat) {
            var rows = '';
            Object.keys(byTrainer).forEach(function (tid) {
                var g = byTrainer[tid] || {};
                var val = g[cat.key] || '';
                var mark = g[cat.key + '_mark'] || '';
                var drawing = g[cat.key + '_mode'] === 'draw' ? (g[cat.key + '_drawing'] || '') : '';
                if (!val && !mark && !drawing) return;
                var who = esc(g.trainerName || names[tid] || tid.slice(0, 6));
                var body = '';
                if (cat.type === 'passfail') {
                    var cond = val.indexOf('conditional:') === 0 ? val.substring(12) : '';
                    var label = val.indexOf('conditional:') === 0 ? t('prepConditional')
                        : val === 'pass' ? t('prepRecommended') : val === 'fail' ? t('prepNotYet') : esc(val);
                    body = '<strong>' + label + '</strong>' + (cond ? ' — ' + esc(cond) : '');
                } else {
                    if (mark && !cat.hideMarks) body += '<span class="comp-badge comp-badge-' + mark + '">' + _markLabel(mark) + '</span> ';
                    if (val) body += esc(val);
                }
                if (drawing) body += '<img src="' + esc(drawing) + '" class="prep-notes-drawing" alt="">';
                rows += '<div class="prep-notes-row"><span class="trainer-label">' + who + ':</span> ' + body + '</div>';
            });
            if (!rows) return;
            any = true;
            var catName = cat.key === 'rank_approval' && !(pe.customCategories || {}).rank_approval
                ? t('prepRecommendationCat') : (cat[lang] || cat.key);
            html += '<div class="prep-notes-cat"><div class="prep-notes-cat-name">' + esc(catName) + '</div>' + rows + '</div>';
        });
        if (!any) html += '<p class="dup-help">' + t('prepNoNotes') + '</p>';

        html += '<div class="modal-actions">';
        html += '<button class="btn btn-outline" id="btn-open-prep">' + t('openPrepSession') + '</button>';
        html += '<button class="btn btn-primary" id="btn-close-prep">' + t('close') + '</button>';
        html += '</div></div></div>';

        var modalContainer = document.getElementById('modal-container');
        modalContainer.innerHTML = html;
        function close() { modalContainer.innerHTML = ''; }
        document.getElementById('btn-close-prep').addEventListener('click', close);
        document.getElementById('prep-notes-overlay').addEventListener('click', function (e) { if (e.target === this) close(); });
        document.getElementById('btn-open-prep').addEventListener('click', function () {
            close();
            App.Router.navigate('#/exam/' + pe.id);
        });
    }

    // --- Possible duplicates ---
    //
    // The invite link refuses a second registration of the exact same name and
    // birthdate, but it cannot catch a spelling variant ("Yossi"/"Yosi"), a
    // missing birthdate, or a trainer adding someone who also registered. Those
    // are flagged here for a trainer to merge or dismiss.

    var _GRADE_META = { trainerId: 1, trainerName: 1, updatedAt: 1 };

    function hasGrades(examineeId) {
        var byTrainer = cachedGrades[examineeId] || {};
        return Object.keys(byTrainer).some(function (tid) {
            var g = byTrainer[tid] || {};
            return Object.keys(g).some(function (k) {
                if (_GRADE_META[k]) return false;
                var v = g[k];
                if (v == null) return false;
                if (typeof v === 'string') return v.trim() !== '';
                return true;
            });
        });
    }

    function duplicateGroups(examinees) {
        return App.Utils.findDuplicateGroups(examinees || getSortedExaminees(),
            (cachedExam && cachedExam.notDuplicates) || []);
    }

    function renderDuplicateBanner(examinees) {
        var groups = duplicateGroups(examinees);
        if (!groups.length) return '';
        var t = App.I18n.t;
        return '<div class="dup-banner" role="status">' +
            '<span class="dup-banner-icon">&#9888;</span>' +
            '<span class="dup-banner-text">' + t('possibleDuplicates').replace('{n}', groups.length) + '</span>' +
            '<button class="btn btn-sm btn-outline" id="btn-review-duplicates">' + t('reviewDuplicates') + '</button>' +
            '</div>';
    }

    // Which record survives a merge, unless the trainer picks another: the one
    // already graded, then one the student registered themselves (it holds
    // their own answers and their edit link), then one with a photo, then the
    // earliest.
    function defaultKeep(records) {
        function score(ex) {
            return (hasGrades(ex.id) ? 8 : 0) +
                (String(ex.addedBy || '').indexOf('self-registration') === 0 ? 4 : 0) +
                (App.PhotoUpload.isUsablePhoto(ex.photoUrl) ? 2 : 0);
        }
        return records.slice().sort(function (a, b) {
            var d = score(b) - score(a);
            if (d) return d;
            return (a.order || 0) - (b.order || 0);
        })[0].id;
    }

    function showDuplicatesModal() {
        var t = App.I18n.t;
        var esc = App.Utils.escapeHtml;
        var modalContainer = document.getElementById('modal-container');
        var groups = duplicateGroups();
        if (!groups.length) { modalContainer.innerHTML = ''; return; }

        var html = '<div class="modal-overlay" id="dup-overlay"><div class="modal dup-modal">';
        html += '<h2>' + t('reviewDuplicates') + '</h2>';
        html += '<p class="dup-help">' + t('duplicatesHelp') + '</p>';

        groups.forEach(function (ids, gi) {
            var records = ids.map(function (id) { return cachedExaminees[id]; }).filter(Boolean);
            var graded = records.filter(function (ex) { return hasGrades(ex.id); });
            var keepId = defaultKeep(records);

            html += '<div class="dup-group" data-group="' + gi + '">';
            html += '<div class="dup-cards">';
            records.forEach(function (ex) {
                var isGraded = hasGrades(ex.id);
                html += '<label class="dup-card">';
                html += '<input type="radio" name="dup-keep-' + gi + '" value="' + ex.id + '"' +
                    (ex.id === keepId ? ' checked' : '') + '>';
                html += '<div class="dup-card-body">';
                if (App.PhotoUpload.isUsablePhoto(ex.photoUrl)) {
                    html += '<img class="dup-photo" src="' + esc(ex.photoUrl) + '" alt="">';
                } else {
                    html += '<div class="dup-photo dup-photo-empty">&#128100;</div>';
                }
                html += '<div class="dup-name">' + esc((ex.firstName || '') + ' ' + (ex.lastName || '')) + '</div>';
                html += '<div class="dup-row">' + t('dateOfBirth') + ': ' +
                    esc(ex.dateOfBirth ? App.Utils.formatDate(App.Utils.normalizeDate(ex.dateOfBirth) || ex.dateOfBirth) : '—') + '</div>';
                if (ex.club) html += '<div class="dup-row">' + esc(ex.club) + '</div>';
                if (ex.rank) html += '<div class="dup-row">' + esc(ex.rank) + '</div>';
                html += '<div class="dup-tags">';
                html += '<span class="dup-tag">' + (String(ex.addedBy || '').indexOf('self-registration') === 0
                    ? t('dupSelfRegistered') : t('dupAddedByTrainer')) + '</span>';
                if (isGraded) html += '<span class="dup-tag dup-tag-graded">' + t('dupHasGrades') + '</span>';
                html += '</div>';
                html += '<div class="dup-keep-label">' + t('dupKeepThis') + '</div>';
                html += '</div></label>';
            });
            html += '</div>';

            html += '<div class="dup-error auth-error" style="display:none"></div>';
            html += '<div class="dup-actions">';
            if (graded.length > 1) {
                // Merging would throw away one trainer-graded record. Leave that
                // to a person deleting by hand, knowingly.
                html += '<p class="dup-blocked">' + t('dupBothGraded') + '</p>';
            } else {
                html += '<button class="btn btn-primary btn-sm dup-merge-btn" data-group="' + gi + '">' + t('mergeRecords') + '</button>';
            }
            html += '<button class="btn btn-outline btn-sm dup-distinct-btn" data-group="' + gi + '">' + t('notSamePerson') + '</button>';
            html += '</div>';
            html += '</div>';
        });

        html += '<div class="modal-actions"><button class="btn btn-outline" id="btn-close-dup">' + t('close') + '</button></div>';
        html += '</div></div>';
        modalContainer.innerHTML = html;

        function close() { modalContainer.innerHTML = ''; }
        document.getElementById('btn-close-dup').addEventListener('click', close);
        document.getElementById('dup-overlay').addEventListener('click', function (e) { if (e.target === this) close(); });

        function groupError(gi, msg) {
            var el = modalContainer.querySelector('.dup-group[data-group="' + gi + '"] .dup-error');
            if (!el) return;
            el.textContent = msg;
            el.style.display = msg ? '' : 'none';
        }

        modalContainer.querySelectorAll('.dup-merge-btn').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var gi = parseInt(btn.dataset.group, 10);
                var ids = groups[gi];
                var checked = modalContainer.querySelector('input[name="dup-keep-' + gi + '"]:checked');
                if (!checked) return;
                var keepId = checked.value;
                var dropIds = ids.filter(function (id) { return id !== keepId; });
                if (dropIds.some(hasGrades)) {
                    groupError(gi, t('dupKeepGraded'));
                    return;
                }
                groupError(gi, '');
                btn.disabled = true;
                try {
                    var records = {};
                    ids.forEach(function (id) { records[id] = cachedExaminees[id]; });
                    var info = await App.Storage.mergeExaminees(currentExamId, keepId, dropIds, records);
                    App.Undo.push('recordsMerged', async function () {
                        await App.Storage.undoMerge(currentExamId, info);
                    });
                    // The examinee listener re-renders the table (and closes this);
                    // reopen it if other groups are still waiting.
                    setTimeout(function () {
                        if (duplicateGroups().length && document.getElementById('modal-container')) showDuplicatesModal();
                    }, 400);
                } catch (err) {
                    btn.disabled = false;
                    groupError(gi, t('error') + ': ' + (err.message || err));
                }
            });
        });

        modalContainer.querySelectorAll('.dup-distinct-btn').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var gi = parseInt(btn.dataset.group, 10);
                btn.disabled = true;
                try {
                    var pairs = await App.Storage.markNotDuplicates(currentExamId, groups[gi]);
                    var known = cachedExam.notDuplicates || [];
                    pairs.forEach(function (p) { if (known.indexOf(p) === -1) known.push(p); });
                    cachedExam.notDuplicates = known;
                    // Nothing about the students changed, so no listener fires;
                    // redraw here.
                    renderTable();
                    if (duplicateGroups().length) showDuplicatesModal();
                } catch (err) {
                    btn.disabled = false;
                    groupError(gi, t('error') + ': ' + (err.message || err));
                }
            });
        });
    }

    function bindEvents() {
        var t = App.I18n.t;

        var dupBtn = document.getElementById('btn-review-duplicates');
        if (dupBtn) dupBtn.addEventListener('click', showDuplicatesModal);

        document.querySelectorAll('.req-flag').forEach(function (btn) {
            btn.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                showRequirementsModal(btn.dataset.id);
            });
        });

        document.getElementById('btn-back-list').addEventListener('click', function () {
            App.Router.navigate('#/');
        });

        document.getElementById('btn-add-examinee').addEventListener('click', function () {
            showAddExamineeModal();
        });

        // Empty-state shortcuts — only rendered when the exam has no students yet.
        var emptyAdd = document.getElementById('btn-empty-add-examinee');
        if (emptyAdd) emptyAdd.addEventListener('click', showAddExamineeModal);
        var emptyImport = document.getElementById('btn-empty-import-exam');
        if (emptyImport) emptyImport.addEventListener('click', openImportFromExam);

        document.getElementById('btn-general-remarks').addEventListener('click', showGeneralRemarksModal);

        // Manage Test dropdown
        bindMenuDropdown('btn-manage-test', 'manage-test-menu', function (action) {
            if (action === 'manage-categories') showManageCategoriesModal();
            else if (action === 'import-from-exam') openImportFromExam();
            else if (action === 'import') document.getElementById('import-students-file').click();
            else if (action === 'export') showExportModal();
            else if (action === 'sync-directory') syncStudentDirectory();
            else if (action === 'share') showShareModal();
            else if (action === 'invite') showInviteModal();
        });

        // Labeled sort button in the category column header
        var sortBtn = document.getElementById('btn-cat-sort');
        if (sortBtn) sortBtn.addEventListener('click', showSortModal);

        bindViewSwitch();
        bindFocusNav();

        // Draft/Published two-segment toggle
        document.querySelectorAll('.draft-toggle-seg').forEach(function (seg) {
            seg.addEventListener('click', async function () {
                var targetMode = seg.dataset.mode; // 'private' | 'published'
                var currentlyPrivate = App.Draft.isPrivate(currentExamId);
                var userId = App.Auth.getUserId();

                if (targetMode === 'private' && !currentlyPrivate) {
                    App.Draft.setMode(currentExamId, 'private');
                    renderTable();
                    return;
                }
                if (targetMode === 'published' && currentlyPrivate) {
                    // Publish pending drafts with progress UI
                    var pending = App.Draft.pendingCount(currentExamId, userId);
                    if (pending > 0) {
                        if (!confirm(t('publishDraft') + ' (' + pending + ')?')) return;
                        var progress = document.getElementById('publish-progress');
                        // Disable both segments during publish
                        document.querySelectorAll('.draft-toggle-seg').forEach(function (s) { s.disabled = true; });
                        if (progress) {
                            progress.style.display = '';
                            progress.textContent = t('publishing') + ' 0 ' + t('ofTotal') + ' ' + pending + '...';
                        }
                        try {
                            await App.Draft.publish(currentExamId, userId, function (info) {
                                if (progress) {
                                    progress.textContent = t('publishing') + ' ' + info.done + ' ' + t('ofTotal') + ' ' + info.total + '...';
                                }
                            });
                            App.showToast(t('draftPublished'));
                        } catch (err) {
                            alert(t('error') + ': ' + (err.message || err));
                        } finally {
                            if (progress) { progress.style.display = 'none'; progress.textContent = ''; }
                            document.querySelectorAll('.draft-toggle-seg').forEach(function (s) { s.disabled = false; });
                        }
                    }
                    App.Draft.setMode(currentExamId, 'published');
                    renderTable();
                }
                // If clicking the active segment, no-op
            });
        });

        document.getElementById('import-students-file').addEventListener('change', async function (e) {
            var file = e.target.files[0];
            if (!file) return;
            e.target.value = ''; // reset so same file can be reselected later
            var lower = file.name.toLowerCase();
            try {
                App.showToast(t('loading'));
                if (lower.endsWith('.json')) {
                    await new Promise(function (resolve, reject) {
                        App.Storage.importExam(file, function (err) { err ? reject(err) : resolve(); });
                    });
                } else if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv')) {
                    await App.Storage.importExamineesFromFile(currentExamId, file);
                    App.showToast(t('studentsImported'));
                } else {
                    alert(t('invalidFileFormat'));
                }
            } catch (err) {
                alert(t('error') + ': ' + (err.message || err));
            }
        });

        document.querySelectorAll('.remove-examinee-btn').forEach(function (btn) {
            btn.addEventListener('click', async function (e) {
                e.stopPropagation();
                e.preventDefault();
                var exId = btn.dataset.id;
                var exData = cachedExaminees[exId];
                if (!exData) return;
                await App.Storage.removeExaminee(currentExamId, exId);
                App.Undo.push('examineeDeleted', async function () {
                    await App.Storage.restoreExaminee(currentExamId, exId, exData);
                });
            });
        });

        document.querySelectorAll('.export-rec-btn').forEach(function (btn) {
            btn.addEventListener('click', function (e) {
                e.stopPropagation();
                e.preventDefault();
                exportRecommendation(btn.dataset.id);
            });
        });

        document.querySelectorAll('.grade-textarea').forEach(function (ta) {
            ta.addEventListener('input', function () {
                ta.style.height = 'auto';
                ta.style.height = Math.max(60, ta.scrollHeight) + 'px';
                autoSave(ta.dataset.examinee, ta.dataset.category, ta.value);
                // Feed back into autocomplete index so newly-typed phrases become
                // candidates immediately (no waiting for save+rebuild).
                if (App.Autocomplete && ta.value) {
                    App.Autocomplete.noteWritten(ta.dataset.category, ta.value);
                }
            });
        });

        // Pass/fail buttons
        document.querySelectorAll('.passfail-selector').forEach(function (sel) {
            var cell = sel.parentElement;
            var condWrapper = cell.querySelector('.condition-wrapper');
            var condInput = cell.querySelector('.condition-input');
            var newRankWrapper = cell.querySelector('.newrank-wrapper');
            sel.querySelectorAll('.pf-btn').forEach(function (btn) {
                btn.addEventListener('click', function () {
                    var exId = sel.dataset.examinee;
                    var catKey = sel.dataset.category;
                    var val = btn.dataset.value;
                    // Toggle: click same button to deselect
                    var currentActive = sel.querySelector('.pf-btn.active');
                    if (currentActive === btn) {
                        btn.classList.remove('active');
                        if (condWrapper) condWrapper.classList.add('hidden');
                        if (newRankWrapper) newRankWrapper.classList.add('hidden');
                        saveGrade(exId, catKey, '');
                    } else {
                        sel.querySelectorAll('.pf-btn').forEach(function (b) { b.classList.remove('active'); });
                        btn.classList.add('active');
                        var showRank = !isPrep() && (val === 'pass' || val === 'conditional');
                        if (newRankWrapper) newRankWrapper.classList.toggle('hidden', !showRank);
                        if (val === 'conditional') {
                            if (condWrapper) condWrapper.classList.remove('hidden');
                            if (condInput) condInput.focus();
                            saveGrade(exId, catKey, 'conditional:' + (condInput ? condInput.value : ''));
                        } else {
                            if (condWrapper) condWrapper.classList.add('hidden');
                            saveGrade(exId, catKey, val);
                        }
                    }
                });
            });
        });

        // Condition text inputs
        document.querySelectorAll('.condition-input').forEach(function (ta) {
            ta.addEventListener('input', function () {
                saveGrade(ta.dataset.examinee, ta.dataset.category, 'conditional:' + ta.value);
            });
        });

        // Pen toggle buttons on grade cells / conditional inputs
        document.querySelectorAll('.pen-toggle-btn').forEach(function (btn) {
            // Skip already-bound buttons in modals (we bind those separately)
            if (!btn.dataset.examinee) return;
            btn.addEventListener('click', function (e) {
                e.stopPropagation();
                // If already in draw mode, switch back to text mode
                if (btn.classList.contains('active')) {
                    switchFieldToText(btn.dataset.examinee, btn.dataset.category);
                } else {
                    openCellDrawingCanvas(btn);
                }
            });
        });

        // Tap on existing drawing thumbnails reopens the canvas with the current drawing
        document.querySelectorAll('.drawing-thumbnail').forEach(function (img) {
            if (!img.dataset.examinee) return;
            img.addEventListener('click', function (e) {
                e.stopPropagation();
                openCellDrawingCanvas(img);
            });
        });

        // Competence mark buttons (V / ? / X)
        document.querySelectorAll('.competence-marks').forEach(function (group) {
            var exId = group.dataset.examinee;
            var catKey = group.dataset.category;
            group.querySelectorAll('.comp-btn').forEach(function (btn) {
                btn.addEventListener('click', function () {
                    var mark = btn.dataset.mark;
                    var current = btn.classList.contains('active') ? mark : '';
                    var newMark = (current === mark) ? '' : mark; // toggle
                    group.querySelectorAll('.comp-btn').forEach(function (b) { b.classList.remove('active'); });
                    if (newMark) btn.classList.add('active');
                    saveGrade(exId, catKey + '_mark', newMark);
                });
            });
        });

        // New rank selects (inside rank_approval pass/fail cells)
        document.querySelectorAll('.newrank-wrapper').forEach(function (wrapper) {
            var exId = wrapper.dataset.examinee;
            var catKey = wrapper.dataset.category;
            var sel = wrapper.querySelector('.newrank-select');
            if (sel) {
                sel.addEventListener('change', function () {
                    saveGrade(exId, catKey + '_newRank', sel.value);
                });
            }
        });

        // Select-mode toggle
        var selectModeBtn = document.getElementById('btn-select-mode');
        if (selectModeBtn) {
            selectModeBtn.addEventListener('click', function () {
                selectMode = !selectMode;
                if (!selectMode) selectedExamineeIds.clear();
                renderTable();
            });
        }

        // Checkboxes on examinee headers — preserve scroll by updating only the bulk
        // bar (no full table re-render).
        document.querySelectorAll('.examinee-select-cb').forEach(function (cb) {
            cb.addEventListener('click', function (e) { e.stopPropagation(); });
            cb.addEventListener('change', function () {
                var id = cb.dataset.id;
                if (cb.checked) selectedExamineeIds.add(id);
                else selectedExamineeIds.delete(id);
                renderBulkBar();
            });
        });

        // Bulk-bar action buttons are wired inside renderBulkBar() now

        // Keyboard shortcuts on grade table
        bindGradeKeyboard();
    }

    function bindGradeKeyboard() {
        var table = document.querySelector('.grading-table');
        if (!table) return;
        table.addEventListener('keydown', function (e) {
            var el = e.target;
            if (!el.matches || !el.matches('.grade-textarea, .condition-input')) return;
            // Ctrl/Cmd + 1/2/3 → V / ? / X
            if ((e.ctrlKey || e.metaKey) && (e.key === '1' || e.key === '2' || e.key === '3')) {
                e.preventDefault();
                var mark = e.key === '1' ? 'v' : e.key === '2' ? 'q' : 'x';
                var cell = el.closest('.grade-cell');
                var btn = cell && cell.querySelector('.comp-btn[data-mark="' + mark + '"]');
                if (btn) btn.click();
                return;
            }
            if (e.key === 'Tab') {
                e.preventDefault();
                moveCellFocus(el, e.shiftKey ? -1 : 1);
            } else if (e.key === 'Escape') {
                el.blur();
            }
        });
    }

    function moveCellFocus(currentInput, dir) {
        var cell = currentInput.closest('.grade-cell');
        if (!cell) return;
        var exId = cell.dataset.examinee;
        var allCellsForEx = Array.from(document.querySelectorAll('.grade-cell[data-examinee="' + exId + '"]'));
        var idx = allCellsForEx.indexOf(cell);
        var nextCell = allCellsForEx[idx + dir];
        if (!nextCell) return;
        var nextInput = nextCell.querySelector('.grade-textarea, .condition-input');
        if (nextInput && !nextInput.classList.contains('hidden')) {
            nextInput.focus();
            try { nextInput.select(); } catch (e) { /* not all inputs support select */ }
        }
    }

    function showAddExamineeModal() {
        var t = App.I18n.t;
        var modalContainer = document.getElementById('modal-container');
        var html = '<div class="modal-overlay" id="add-examinee-overlay">';
        html += '<div class="modal">';
        html += '<h2>' + t('addExaminee') + '</h2>';
        html += '<div class="form-row">';
        html += '<div class="form-group">';
        html += '<label>' + t('firstName') + '</label>';
        html += '<input type="text" id="new-first-name" autofocus>';
        html += '</div>';
        html += '<div class="form-group">';
        html += '<label>' + t('lastName') + '</label>';
        html += '<input type="text" id="new-last-name">';
        html += '</div>';
        html += '</div>';
        html += App.Utils.buildRankSelect('new-rank', '', t('rank'));
        html += '<div class="modal-actions">';
        html += '<button class="btn btn-primary" id="btn-confirm-add">' + t('create') + '</button>';
        html += '<button class="btn btn-outline" id="btn-cancel-add">' + t('cancel') + '</button>';
        html += '</div>';
        html += '</div>';
        html += '</div>';
        modalContainer.innerHTML = html;

        document.getElementById('btn-confirm-add').addEventListener('click', addExaminee);
        document.getElementById('btn-cancel-add').addEventListener('click', function () { modalContainer.innerHTML = ''; });
        document.getElementById('add-examinee-overlay').addEventListener('click', function (e) { if (e.target === this) modalContainer.innerHTML = ''; });
        document.getElementById('new-first-name').addEventListener('keydown', function (e) { if (e.key === 'Enter') addExaminee(); });
        document.getElementById('new-first-name').focus();
    }

    async function addExaminee() {
        var firstName = document.getElementById('new-first-name').value.trim();
        var lastName = document.getElementById('new-last-name').value.trim();
        var rank = document.getElementById('new-rank').value.trim();
        if (!firstName) { document.getElementById('new-first-name').focus(); return; }
        document.getElementById('modal-container').innerHTML = '';
        await App.Storage.addExaminee(currentExamId, firstName, lastName, rank);
    }

    async function showShareModal() {
        var t = App.I18n.t;
        var exam = cachedExam;
        var trainerNames = exam.trainerNames || {};
        var currentTrainerIds = exam.trainerIds || [];
        var modalContainer = document.getElementById('modal-container');

        // Load trainers from previous exams
        var knownTrainers = await App.Storage.getKnownTrainers();
        // Filter out trainers already in this exam
        var suggestedTrainers = Object.keys(knownTrainers).filter(function (tid) {
            return currentTrainerIds.indexOf(tid) === -1;
        });

        var html = '<div class="modal-overlay" id="share-overlay">';
        html += '<div class="modal">';
        html += '<h2>' + t('shareExam') + '</h2>';

        // Current trainers list
        html += '<div class="trainer-list"><h3>' + t('sharedTrainers') + '</h3>';
        currentTrainerIds.forEach(function (tid) {
            var name = trainerNames[tid] || tid.slice(0, 8);
            var label = tid === exam.ownerId ? ' (' + t('owner') + ')' : '';
            var youLabel = tid === App.Auth.getUserId() ? ' (' + t('you') + ')' : '';
            html += '<div class="trainer-item">' + App.Utils.escapeHtml(name) + label + youLabel + '</div>';
        });
        html += '</div>';

        // Suggested trainers from previous exams
        if (suggestedTrainers.length > 0) {
            html += '<div class="trainer-list" style="margin-top:14px"><h3>' + t('fromPreviousExams') + '</h3>';
            suggestedTrainers.forEach(function (tid) {
                var name = knownTrainers[tid];
                html += '<div class="trainer-item trainer-item-suggest">';
                html += '<span>' + App.Utils.escapeHtml(name) + '</span>';
                html += '<button class="btn btn-sm btn-outline btn-quick-add" data-id="' + tid + '" data-name="' + App.Utils.escapeHtml(name) + '">+ ' + t('addTrainer') + '</button>';
                html += '</div>';
            });
            html += '</div>';
        }

        // Manual email input
        html += '<div class="form-group" style="margin-top:16px"><label>' + t('trainerEmail') + '</label>';
        html += '<input type="email" id="trainer-email" placeholder="email@example.com"></div>';
        html += '<div id="share-error" class="auth-error" style="display:none"></div>';
        html += '<div class="modal-actions">';
        html += '<button class="btn btn-primary" id="btn-add-trainer">' + t('addTrainer') + '</button>';
        html += '<button class="btn btn-outline" id="btn-close-share">' + t('cancel') + '</button>';
        html += '</div></div></div>';
        modalContainer.innerHTML = html;

        // Quick-add buttons (from previous exams)
        document.querySelectorAll('.btn-quick-add').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                btn.disabled = true;
                await App.Storage.addTrainerById(currentExamId, btn.dataset.id, btn.dataset.name);
                cachedExam = await App.Storage.getExam(currentExamId);
                App.showToast(t('trainerAdded'));
                showShareModal();
            });
        });

        document.getElementById('btn-add-trainer').addEventListener('click', async function () {
            var email = document.getElementById('trainer-email').value.trim().toLowerCase();
            if (!email) return;
            var errorEl = document.getElementById('share-error');
            errorEl.style.display = 'none';
            var result = await App.Storage.addTrainerByEmail(currentExamId, email);
            if (result.error) { errorEl.textContent = t('trainerNotFound'); errorEl.style.display = ''; }
            else { cachedExam = await App.Storage.getExam(currentExamId); App.showToast(t('trainerAdded')); showShareModal(); }
        });
        document.getElementById('btn-close-share').addEventListener('click', function () { modalContainer.innerHTML = ''; });
        document.getElementById('share-overlay').addEventListener('click', function (e) { if (e.target === this) modalContainer.innerHTML = ''; });
    }

    function showInviteModal() {
        var t = App.I18n.t;
        var exam = cachedExam;
        var modalContainer = document.getElementById('modal-container');
        var code = exam.invitationCode || '';
        var baseUrl = window.location.origin + window.location.pathname;
        var link = baseUrl + '#/invite/' + currentExamId;

        if (code) {
            // Ensure examInvitations doc is up to date (backward compat for pre-existing codes)
            App.Storage.syncInvitationDoc(currentExamId, code, exam.name, exam.date,
                exam.beltSystems || exam.beltSystem, exam.examType || '')
                .catch(function () {});
        }

        var html = '<div class="modal-overlay" id="invite-overlay"><div class="modal">';
        html += '<h2>' + t('inviteExaminees') + '</h2>';
        if (code) {
            html += '<div class="form-group"><label>' + t('invitationLink') + '</label>';
            html += '<div class="copy-field"><input type="text" id="invite-link" value="' + link + '" readonly>';
            html += '<button class="btn btn-sm btn-outline" id="btn-copy-link">' + t('copyLink') + '</button></div></div>';
            html += '<div class="form-group"><label>' + t('accessCode') + '</label>';
            html += '<div class="copy-field"><input type="text" id="invite-code" value="' + code + '" readonly class="code-display">';
            html += '<button class="btn btn-sm btn-outline" id="btn-copy-code">' + t('copyCode') + '</button></div></div>';
        } else {
            html += '<p style="margin-bottom:16px">' + t('inviteExaminees') + '</p>';
        }
        html += '<div class="modal-actions">';
        if (!code) html += '<button class="btn btn-primary" id="btn-generate-code">' + t('create') + '</button>';
        html += '<button class="btn btn-outline" id="btn-close-invite">' + t('cancel') + '</button>';
        html += '</div></div></div>';
        modalContainer.innerHTML = html;

        var generateBtn = document.getElementById('btn-generate-code');
        if (generateBtn) { generateBtn.addEventListener('click', async function () { cachedExam.invitationCode = await App.Storage.generateInvitationCode(currentExamId); showInviteModal(); }); }
        var copyLinkBtn = document.getElementById('btn-copy-link');
        if (copyLinkBtn) { copyLinkBtn.addEventListener('click', function () { navigator.clipboard.writeText(document.getElementById('invite-link').value); App.showToast(t('copied')); }); }
        var copyCodeBtn = document.getElementById('btn-copy-code');
        if (copyCodeBtn) { copyCodeBtn.addEventListener('click', function () { navigator.clipboard.writeText(document.getElementById('invite-code').value); App.showToast(t('copied')); }); }
        document.getElementById('btn-close-invite').addEventListener('click', function () { modalContainer.innerHTML = ''; });
        document.getElementById('invite-overlay').addEventListener('click', function (e) { if (e.target === this) modalContainer.innerHTML = ''; });
    }

    // Pull students in from another exam, each with the belt they earned there.
    // The picker and review screens live in App.ImportStudents because the exam
    // list uses the identical review step after creating an exam.
    function openImportFromExam() {
        App.ImportStudents.openPicker({
            targetExam: {
                id: currentExamId,
                groupKey: (cachedExam && cachedExam.groupKey) || ''
            },
            onDone: function () { renderTable(); }
        });
    }

    // --- Manage Categories Modal ---

    function showManageCategoriesModal(opts) {
        opts = opts || {};
        var t = App.I18n.t;
        var lang = App.I18n.getLang();
        var modalContainer = document.getElementById('modal-container');
        var categories = App.Utils.getCategoriesOrdered(categoryOrder, customCategories);
        var expandedKey = opts.expandedKey || null;

        var html = '<div class="modal-overlay" id="cat-mgr-overlay"><div class="modal modal-wide">';
        html += '<h2>' + t('manageCategories') + '</h2>';
        html += '<div class="cat-mgr-list" id="cat-mgr-list">';
        categories.forEach(function (cat) {
            var isExpanded = expandedKey === cat.key;
            html += '<div class="cat-mgr-row' + (isExpanded ? ' expanded' : '') + '" data-key="' + cat.key + '" draggable="true">';
            // Summary row (always visible): drag handle + chevron + name
            html += '<div class="cat-mgr-summary">';
            html += '<span class="cat-mgr-drag-handle" title="' + t('dragToReorder') + '">⋮⋮</span>';
            html += '<span class="cat-mgr-chevron">' + (isExpanded ? '▼' : '▶') + '</span>';
            html += '<div class="cat-mgr-name-block">';
            html += '<div class="cat-mgr-name">' + App.Utils.escapeHtml(cat[lang] || cat.he || cat.key) + '</div>';
            var altLang = lang === 'he' ? 'en' : 'he';
            if (cat[altLang] && cat[altLang] !== cat[lang]) {
                html += '<div class="cat-mgr-name-alt">' + App.Utils.escapeHtml(cat[altLang]) + '</div>';
            }
            html += '</div>';
            html += '</div>';
            // Expanded content
            if (isExpanded) {
                html += '<div class="cat-mgr-expanded">';
                if (cat.type !== 'passfail') {
                    html += '<label class="cat-mgr-marks-label">';
                    html += '<input type="checkbox" class="cat-mgr-marks-cb" data-key="' + cat.key + '"' + (cat.hideMarks ? '' : ' checked') + '> ';
                    html += t('showMarks');
                    html += '</label>';
                }
                html += '<div class="cat-mgr-expanded-actions">';
                html += '<button class="btn btn-sm btn-outline cat-edit-btn" data-key="' + cat.key + '">✏️ ' + t('editCategory') + '</button>';
                html += '<button class="btn btn-sm btn-danger cat-delete-btn" data-key="' + cat.key + '">🗑️ ' + t('delete') + '</button>';
                html += '</div>';
                html += '</div>';
            }
            html += '</div>';
        });
        html += '</div>';
        html += '<div class="modal-actions" style="justify-content:space-between;flex-wrap:wrap;gap:8px">';
        html += '<button class="btn btn-outline" id="btn-add-category">+ ' + t('addCategory') + '</button>';
        html += '<button class="btn btn-outline" id="btn-open-presets">' + t('categoryPresets') + '</button>';
        html += '<button class="btn btn-outline" id="btn-close-cat-mgr">' + t('cancel') + '</button>';
        html += '</div></div></div>';
        modalContainer.innerHTML = html;

        // Per-row click → expand/collapse (one at a time, accordion-style)
        document.querySelectorAll('.cat-mgr-summary').forEach(function (summary) {
            summary.addEventListener('click', function (e) {
                if (e.target.classList.contains('cat-mgr-drag-handle')) return;
                var row = summary.closest('.cat-mgr-row');
                var key = row && row.dataset.key;
                if (!key) return;
                var nextKey = (expandedKey === key) ? null : key;
                showManageCategoriesModal({ expandedKey: nextKey });
            });
        });

        // V/?/X marks toggle (within expanded section)
        document.querySelectorAll('.cat-mgr-marks-cb').forEach(function (cb) {
            cb.addEventListener('click', function (e) { e.stopPropagation(); });
            cb.addEventListener('change', async function () {
                var key = cb.dataset.key;
                var existing = customCategories[key] || {};
                if (cb.checked) {
                    delete existing.hideMarks;
                    if (Object.keys(existing).length === 0) delete customCategories[key];
                    else customCategories[key] = existing;
                } else {
                    existing.hideMarks = true;
                    customCategories[key] = existing;
                }
                await App.Storage.updateCustomCategories(currentExamId, customCategories);
                cachedExam.customCategories = customCategories;
            });
        });

        // Edit / Delete buttons inside expanded section — stop propagation so click
        // doesn't collapse the row.
        document.querySelectorAll('.cat-edit-btn').forEach(function (btn) {
            btn.addEventListener('click', function (e) {
                e.stopPropagation();
                showCategoryEditForm(btn.dataset.key);
            });
        });
        document.querySelectorAll('.cat-delete-btn').forEach(function (btn) {
            btn.addEventListener('click', async function (e) {
                e.stopPropagation();
                if (!confirm(t('confirmDeleteCategory'))) return;
                await deleteCategories([btn.dataset.key], 'categoryDeleted');
                showManageCategoriesModal();
            });
        });

        // HTML5 drag-and-drop reordering of category rows in the modal
        var listEl = document.getElementById('cat-mgr-list');
        var dragKey = null;
        document.querySelectorAll('.cat-mgr-row').forEach(function (row) {
            row.addEventListener('dragstart', function (e) {
                dragKey = row.dataset.key;
                row.classList.add('cat-mgr-dragging');
                e.dataTransfer.effectAllowed = 'move';
                try { e.dataTransfer.setData('text/plain', dragKey); } catch (err) { /* IE */ }
            });
            row.addEventListener('dragover', function (e) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (row.dataset.key !== dragKey) row.classList.add('cat-mgr-drag-over');
            });
            row.addEventListener('dragleave', function () { row.classList.remove('cat-mgr-drag-over'); });
            row.addEventListener('drop', async function (e) {
                e.preventDefault();
                row.classList.remove('cat-mgr-drag-over');
                var targetKey = row.dataset.key;
                if (!dragKey || dragKey === targetKey) return;
                var order = (categoryOrder || App.Utils.DEFAULT_CATEGORY_ORDER).slice();
                var fromIdx = order.indexOf(dragKey);
                var toIdx = order.indexOf(targetKey);
                if (fromIdx === -1 || toIdx === -1) return;
                var item = order.splice(fromIdx, 1)[0];
                order.splice(toIdx, 0, item);
                categoryOrder = order;
                await App.Storage.updateCategoryOrder(currentExamId, order);
                cachedExam.categoryOrder = order;
                showManageCategoriesModal({ expandedKey: expandedKey });
            });
            row.addEventListener('dragend', function () {
                document.querySelectorAll('.cat-mgr-drag-over').forEach(function (x) { x.classList.remove('cat-mgr-drag-over'); });
                row.classList.remove('cat-mgr-dragging');
                dragKey = null;
            });
        });

        document.getElementById('btn-add-category').addEventListener('click', function () {
            showCategoryEditForm(null);
        });
        document.getElementById('btn-open-presets').addEventListener('click', showPresetsModal);
        document.getElementById('btn-close-cat-mgr').addEventListener('click', function () { modalContainer.innerHTML = ''; renderTable(); });
        document.getElementById('cat-mgr-overlay').addEventListener('click', function (e) { if (e.target === this) { modalContainer.innerHTML = ''; renderTable(); } });
    }

    async function deleteCategories(keys, undoLabelKey) {
        // Snapshot what we're about to delete so undo can restore it
        var snapshot = {
            order: categoryOrder.slice(),
            customs: Object.assign({}, customCategories)
        };

        categoryOrder = categoryOrder.filter(function (k) { return keys.indexOf(k) === -1; });
        var customMutated = false;
        keys.forEach(function (k) {
            if (customCategories[k]) { delete customCategories[k]; customMutated = true; }
        });
        if (customMutated) await App.Storage.updateCustomCategories(currentExamId, customCategories);
        await App.Storage.updateCategoryOrder(currentExamId, categoryOrder);
        cachedExam.categoryOrder = categoryOrder;
        cachedExam.customCategories = customCategories;

        if (undoLabelKey) {
            App.Undo.push(undoLabelKey, async function () {
                categoryOrder = snapshot.order;
                customCategories = snapshot.customs;
                await App.Storage.updateCustomCategories(currentExamId, customCategories);
                await App.Storage.updateCategoryOrder(currentExamId, categoryOrder);
                cachedExam.categoryOrder = categoryOrder;
                cachedExam.customCategories = customCategories;
                showManageCategoriesModal();
            });
        }
    }

    function showCategoryEditForm(catKey) {
        var t = App.I18n.t;
        var isNew = !catKey;
        var modalContainer = document.getElementById('modal-container');

        // Find existing values
        var existingHe = '';
        var existingEn = '';
        if (!isNew) {
            var cats = App.Utils.getCategoriesOrdered(categoryOrder, customCategories);
            var existing = cats.find(function (c) { return c.key === catKey; });
            if (existing) { existingHe = existing.he || ''; existingEn = existing.en || ''; }
        }

        var html = '<div class="modal-overlay" id="cat-edit-overlay"><div class="modal">';
        html += '<h2>' + t(isNew ? 'addCategory' : 'editCategory') + '</h2>';
        html += '<div class="form-group"><label>' + t('categoryNameHe') + '</label>';
        html += '<input type="text" id="cat-name-he" value="' + App.Utils.escapeHtml(existingHe) + '" dir="rtl" autofocus></div>';
        html += '<div class="form-group"><label>' + t('categoryNameEn') + '</label>';
        html += '<input type="text" id="cat-name-en" value="' + App.Utils.escapeHtml(existingEn) + '" dir="ltr"></div>';
        html += '<div class="modal-actions">';
        html += '<button class="btn btn-primary" id="btn-save-category">' + t('save') + '</button>';
        html += '<button class="btn btn-outline" id="btn-back-cat-mgr">' + t('cancel') + '</button>';
        html += '</div></div></div>';
        modalContainer.innerHTML = html;
        document.getElementById('cat-name-he').focus();

        document.getElementById('btn-back-cat-mgr').addEventListener('click', showManageCategoriesModal);
        document.getElementById('cat-edit-overlay').addEventListener('click', function (e) { if (e.target === this) modalContainer.innerHTML = ''; });

        document.getElementById('btn-save-category').addEventListener('click', async function () {
            var nameHe = document.getElementById('cat-name-he').value.trim();
            var nameEn = document.getElementById('cat-name-en').value.trim();
            if (!nameHe) { document.getElementById('cat-name-he').focus(); return; }

            if (isNew) {
                var newKey = 'custom_' + Date.now().toString(36);
                customCategories[newKey] = { he: nameHe, en: nameEn || nameHe };
                categoryOrder = categoryOrder.concat([newKey]);
            } else {
                customCategories[catKey] = { he: nameHe, en: nameEn || nameHe };
            }

            await Promise.all([
                App.Storage.updateCustomCategories(currentExamId, customCategories),
                isNew ? App.Storage.updateCategoryOrder(currentExamId, categoryOrder) : Promise.resolve()
            ]);
            cachedExam.categoryOrder = categoryOrder;
            cachedExam.customCategories = customCategories;
            // Stay in category management — re-render it to show updated state
            showManageCategoriesModal();
        });
    }

    // --- General exam remarks modal ---

    async function showGeneralRemarksModal() {
        var t = App.I18n.t;
        var userId = App.Auth.getUserId();
        var modalContainer = document.getElementById('modal-container');
        modalContainer.innerHTML = '<div class="modal-overlay"><div class="modal"><p>' + t('loading') + '</p></div></div>';

        var allRemarks = await App.Storage.getGeneralRemarks(currentExamId);
        var myEntry = allRemarks[userId] || {};
        var myText = myEntry.text || '';
        var myDrawing = myEntry.drawing || '';
        var myMode = myEntry.mode || 'text';
        var otherEntries = Object.entries(allRemarks).filter(function (kv) { return kv[0] !== userId; });

        // Local state held in closure (so re-renders inside modal work without persistence yet)
        var state = { text: myText, drawing: myDrawing, mode: myMode };

        function renderModal() {
            var isDraw = state.mode === 'draw';
            var html = '<div class="modal-overlay" id="remarks-overlay"><div class="modal">';
            html += '<h2>' + t('generalRemarks') + '</h2>';
            html += '<div class="form-group">';
            html += '<label>' + t('yourRemarks') + '</label>';
            html += '<div class="field-with-drawing-row">';
            if (isDraw && state.drawing) {
                html += '<img src="' + state.drawing + '" id="remarks-drawing-thumb" class="drawing-thumbnail" style="max-height:200px" alt="drawing">';
            } else {
                html += '<textarea id="my-general-remarks" rows="5" style="width:100%;resize:vertical">' + App.Utils.escapeHtml(state.text) + '</textarea>';
            }
            html += '<button class="pen-toggle-btn' + (isDraw ? ' active' : '') + '" id="remarks-pen-toggle" type="button" title="' + (isDraw ? t('switchToText') : t('switchToDraw')) + '">✏</button>';
            html += '</div>';
            html += '</div>';

            if (otherEntries.length > 0) {
                html += '<div class="form-group">';
                html += '<label>' + t('othersRemarks') + '</label>';
                otherEntries.forEach(function (kv) {
                    var entry = kv[1];
                    var hasDraw = entry.mode === 'draw' && entry.drawing;
                    if (!entry.text && !hasDraw) return;
                    html += '<div class="other-trainer-note" style="margin-bottom:6px">';
                    html += '<span class="trainer-label">' + App.Utils.escapeHtml(entry.name) + ':</span>';
                    if (hasDraw) {
                        html += '<img src="' + entry.drawing + '" class="drawing-thumbnail" style="max-height:180px" alt="">';
                    } else {
                        html += '<span class="trainer-text" style="white-space:pre-wrap">' + App.Utils.escapeHtml(entry.text) + '</span>';
                    }
                    html += '</div>';
                });
                html += '</div>';
            }

            html += '<div class="modal-actions">';
            html += '<button class="btn btn-primary" id="btn-save-remarks">' + t('save') + '</button>';
            html += '<button class="btn btn-outline" id="btn-close-remarks">' + t('cancel') + '</button>';
            html += '</div></div></div>';
            modalContainer.innerHTML = html;

            // Wire up
            var ta = document.getElementById('my-general-remarks');
            if (ta) {
                ta.addEventListener('input', function () { state.text = ta.value; });
                ta.focus();
            }
            document.getElementById('remarks-pen-toggle').addEventListener('click', async function () {
                if (state.mode === 'draw') {
                    // Switch back to text
                    state.mode = 'text';
                    renderModal();
                } else {
                    // Sync any unsaved text first
                    if (ta) state.text = ta.value;
                    var result = await App.Drawing.openCanvas({
                        initialDataUrl: state.drawing,
                        title: t('drawMode')
                    });
                    if (result.action === 'save') {
                        state.drawing = result.dataUrl;
                        state.mode = 'draw';
                        renderModal();
                    }
                }
            });
            var thumb = document.getElementById('remarks-drawing-thumb');
            if (thumb) {
                thumb.addEventListener('click', async function () {
                    var result = await App.Drawing.openCanvas({
                        initialDataUrl: state.drawing,
                        title: t('drawMode')
                    });
                    if (result.action === 'save') {
                        state.drawing = result.dataUrl;
                        renderModal();
                    }
                });
            }
            document.getElementById('btn-save-remarks').addEventListener('click', async function () {
                // Capture latest text from DOM if still in text mode
                if (ta) state.text = ta.value;
                await App.Storage.saveGeneralRemarks(currentExamId, state.text, {
                    drawing: state.drawing,
                    mode: state.mode
                });
                modalContainer.innerHTML = '';
                App.showToast(t('dataSaved'));
            });
            document.getElementById('btn-close-remarks').addEventListener('click', function () { modalContainer.innerHTML = ''; });
            document.getElementById('remarks-overlay').addEventListener('click', function (e) { if (e.target === this) modalContainer.innerHTML = ''; });
        }

        renderModal();
    }

    // --- Category presets ---

    async function showPresetsModal() {
        var t = App.I18n.t;
        var userId = App.Auth.getUserId();
        var modalContainer = document.getElementById('modal-container');
        modalContainer.innerHTML = '<div class="modal-overlay"><div class="modal"><p>' + t('loading') + '</p></div></div>';

        var presets = await App.Storage.getPresets();

        var html = '<div class="modal-overlay" id="presets-overlay"><div class="modal modal-wide">';
        html += '<h2>' + t('categoryPresets') + '</h2>';

        if (presets.length === 0) {
            html += '<p class="invite-subtitle">' + t('noPresets') + '</p>';
        } else {
            html += '<div class="cat-mgr-list">';
            presets.forEach(function (p) {
                html += '<div class="cat-mgr-row">';
                html += '<span class="cat-mgr-name">' + App.Utils.escapeHtml(p.name) + ' <small style="color:var(--text-secondary)">— ' + App.Utils.escapeHtml(p.createdByName || '') + '</small></span>';
                html += '<div class="cat-mgr-actions">';
                html += '<button class="btn btn-sm btn-primary preset-load-btn" data-id="' + p.id + '">' + t('loadPreset') + '</button>';
                if (p.createdBy === userId) {
                    html += '<button class="btn btn-sm btn-danger preset-delete-btn" data-id="' + p.id + '">' + t('deletePreset') + '</button>';
                }
                html += '</div>';
                html += '</div>';
            });
            html += '</div>';
        }

        html += '<div class="form-group" style="margin-top:12px">';
        html += '<label>' + t('saveAsPreset') + '</label>';
        html += '<div style="display:flex;gap:8px">';
        html += '<input type="text" id="preset-name-input" placeholder="' + t('presetName') + '" style="flex:1">';
        html += '<button class="btn btn-outline" id="btn-save-preset">' + t('save') + '</button>';
        html += '</div></div>';

        html += '<div class="modal-actions">';
        html += '<button class="btn btn-outline" id="btn-close-presets">' + t('cancel') + '</button>';
        html += '</div></div></div>';
        modalContainer.innerHTML = html;

        // Load preset
        document.querySelectorAll('.preset-load-btn').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                var preset = presets.find(function (p) { return p.id === btn.dataset.id; });
                if (!preset) return;
                categoryOrder = preset.categoryOrder || App.Utils.DEFAULT_CATEGORY_ORDER;
                customCategories = preset.customCategories || {};
                await Promise.all([
                    App.Storage.updateCategoryOrder(currentExamId, categoryOrder),
                    App.Storage.updateCustomCategories(currentExamId, customCategories)
                ]);
                cachedExam.categoryOrder = categoryOrder;
                cachedExam.customCategories = customCategories;
                modalContainer.innerHTML = '';
                renderTable();
                App.showToast(t('presetLoaded'));
            });
        });

        // Delete preset (own only)
        document.querySelectorAll('.preset-delete-btn').forEach(function (btn) {
            btn.addEventListener('click', async function () {
                if (!confirm(t('confirmDeletePreset'))) return;
                await App.Storage.deletePreset(btn.dataset.id);
                showPresetsModal();
            });
        });

        // Save current as preset
        document.getElementById('btn-save-preset').addEventListener('click', async function () {
            var name = document.getElementById('preset-name-input').value.trim();
            if (!name) { document.getElementById('preset-name-input').focus(); return; }
            await App.Storage.savePreset(name, categoryOrder, customCategories);
            App.showToast(t('presetSaved'));
            showPresetsModal();
        });

        document.getElementById('btn-close-presets').addEventListener('click', function () { modalContainer.innerHTML = ''; });
        document.getElementById('presets-overlay').addEventListener('click', function (e) { if (e.target === this) modalContainer.innerHTML = ''; });
    }

    // Hook presets into the manage-categories modal: add a "Presets" button

    return { render: render };
})();
