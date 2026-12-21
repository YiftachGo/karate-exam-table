var App = window.App || {};

// ---- Installable app (PWA) ----
// Caught as early as possible: Chrome/Edge/Android fire this once, before or
// soon after the page loads, when the site can be installed.
App._installPrompt = null;
window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    App._installPrompt = e;
    if (App.updateInstallButton) App.updateInstallButton();
});
window.addEventListener('appinstalled', function () {
    App._installPrompt = null;
    App._installed = true;
    if (App.updateInstallButton) App.updateInstallButton();
    if (App.showToast) App.showToast(App.I18n.t('appInstalled'));
});
if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
        navigator.serviceWorker.register('sw.js').catch(function () {});
    });
}

App.init = async function () {
    var settings = App.Storage.getSettings();
    App.I18n.setLang(settings.language || 'he');

    // Init auth and wait for first state
    App.Auth.init();
    await App.Auth.waitForAuth();

    // Load this user's preferences (quick-tags etc.) — non-blocking, but await so
    // first render has them available.
    if (App.Auth.isLoggedIn()) {
        await App.UserPrefs.load();
    }

    App.updateHeader();

    document.getElementById('lang-toggle').addEventListener('click', function () {
        var newLang = App.I18n.getLang() === 'he' ? 'en' : 'he';
        App.I18n.setLang(newLang);
        App.Storage.saveSettings({ language: newLang });
        App.updateHeader();
        App.Router.resolve();
    });

    document.getElementById('btn-install').addEventListener('click', App.installApp);

    document.getElementById('btn-logout').addEventListener('click', function () {
        App.Auth.signOut();
    });

    // Routes
    App.Router.addRoute(/^#\/login$/, function () {
        if (App.Auth.isLoggedIn()) {
            App.Router.navigate('#/');
            return;
        }
        App.AuthPage.render();
    });

    App.Router.addRoute(/^#\/invite\/([^\/]+)$/, function (match) {
        // Invitation route - no auth required
        App.InvitePage.render(match[1]);
    });

    App.Router.addRoute(/^#\/invite\/([^\/]+)\/edit\/([^\/\?]+)(?:\?(.*))?$/, function (match) {
        // Student self-edit route - token auth via query string, no Firebase auth required
        var examId = match[1];
        var examineeId = match[2];
        var query = match[3] || '';
        var token = '';
        query.split('&').forEach(function (pair) {
            var kv = pair.split('=');
            if (kv[0] === 't') token = decodeURIComponent(kv[1] || '');
        });
        App.InvitePage.renderEdit(examId, examineeId, token);
    });

    App.Router.addRoute(/^#\/$/, function () {
        if (!App.Auth.isLoggedIn()) {
            App.Router.navigate('#/login');
            return;
        }
        App.ExamList.render();
    });

    App.Router.addRoute(/^#\/exam\/([^\/]+)$/, function (match) {
        if (!App.Auth.isLoggedIn()) {
            App.Router.navigate('#/login');
            return;
        }
        return App.ExamTable.render(match[1]);
    });

    App.Router.addRoute(/^#\/exam\/([^\/]+)\/examinee\/([^\/]+)$/, function (match) {
        if (!App.Auth.isLoggedIn()) {
            App.Router.navigate('#/login');
            return;
        }
        App.ExamineeDetail.render(match[1], match[2]);
    });

    App.Router.init();
};

App.updateHeader = function () {
    var t = App.I18n.t;
    document.getElementById('app-title').textContent = t('appTitle');
    var langBtn = document.getElementById('lang-toggle');
    langBtn.textContent = App.I18n.getLang() === 'he' ? 'EN' : 'עב';

    App.updateHeaderAuth();
    App.updateInstallButton();
};

App.updateHeaderAuth = function () {
    var t = App.I18n.t;
    var userDisplay = document.getElementById('user-display');
    var logoutBtn = document.getElementById('btn-logout');

    if (App.Auth.isLoggedIn()) {
        userDisplay.textContent = App.Auth.getUserName();
        userDisplay.style.display = '';
        logoutBtn.textContent = t('logout');
        logoutBtn.style.display = '';
    } else {
        userDisplay.style.display = 'none';
        logoutBtn.style.display = 'none';
    }
};

App.isStandaloneApp = function () {
    return !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
        window.navigator.standalone === true;
};

App.isIOS = function () {
    var ua = navigator.userAgent || '';
    return /iphone|ipad|ipod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
};

// The header button shows only when installing is possible and the app is
// not already running installed: Chrome/Edge/Android (native prompt) or
// iPhone/iPad (instructions, since Safari has no install prompt).
App.updateInstallButton = function () {
    var btn = document.getElementById('btn-install');
    if (!btn) return;
    var show = !App._installed && !App.isStandaloneApp() && (!!App._installPrompt || App.isIOS());
    btn.style.display = show ? '' : 'none';
    var label = App.I18n.t('installApp');
    btn.title = label;
    btn.innerHTML = '<span aria-hidden="true">⬇</span><span class="btn-install-text">' + label + '</span>';
};

App.installApp = function () {
    var t = App.I18n.t;
    if (App._installPrompt) {
        var p = App._installPrompt;
        App._installPrompt = null;
        p.prompt();
        p.userChoice.then(function () { App.updateInstallButton(); });
        App.updateInstallButton();
        return;
    }
    var old = document.getElementById('install-overlay');
    if (old) old.remove();
    var steps = App.isIOS() ? t('installIosSteps') : t('installOtherSteps');
    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'install-overlay';
    overlay.innerHTML = '<div class="modal install-modal">' +
        '<img src="icons/icon-192.png" alt="" class="install-modal-icon">' +
        '<h2>' + t('installAppTitle') + '</h2>' +
        '<p>' + steps + '</p>' +
        '<div class="modal-actions"><button class="btn btn-primary" id="install-close">' + t('close') + '</button></div>' +
        '</div>';
    document.body.appendChild(overlay);
    overlay.addEventListener('click', function (e) {
        if (e.target === overlay || e.target.id === 'install-close') overlay.remove();
    });
};

App.showToast = function (message) {
    var existing = document.querySelector('.toast');
    if (existing) existing.remove();
    var toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    document.body.appendChild(toast);
    setTimeout(function () { toast.classList.add('show'); }, 10);
    setTimeout(function () {
        toast.classList.remove('show');
        setTimeout(function () { toast.remove(); }, 300);
    }, 2000);
};

App.showLoading = function () {
    document.getElementById('app').innerHTML = '<div class="loading-screen"><div class="spinner"></div></div>';
};

document.addEventListener('DOMContentLoaded', App.init);
