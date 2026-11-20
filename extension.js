'use strict';

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { QuickMenuToggle, SystemIndicator } from 'resource:///org/gnome/shell/ui/quickSettings.js';

import { DEFAULT_PROFILES } from './profiles.js';

const ICON_NAME = 'preferences-color-symbolic';
const DESAT_NAME = 'monochrome-toggle-desat';
const BC_NAME = 'monochrome-toggle-bc';
const SETTINGS_KEY_ACTIVE = 'active';
const SETTINGS_KEY_PROFILE = 'current-profile';
const DEFAULT_PROFILE_KEY = 'grayscale';
const TRANSITION_MS = 300;
const FRAME_MS = 16;
const EFFECT_PREWARM_DELAY_MS = 500;
const EFFECT_WARMUP_FRAMES = 2;
const PREWARM_DELTA = 0.001;

const BC_STATE_KEYS = ['br', 'bg', 'bb', 'cr', 'cg', 'cb'];
const STATE_KEYS = ['factor', ...BC_STATE_KEYS];
const NEUTRAL = Object.freeze({ factor: 0, br: 0, bg: 0, bb: 0, cr: 0, cg: 0, cb: 0 });
const PREWARM = Object.freeze({
    factor: PREWARM_DELTA,
    br: PREWARM_DELTA,
    bg: 0,
    bb: 0,
    cr: PREWARM_DELTA,
    cg: 0,
    cb: 0,
});

// Track first-use effect setup per Shell process so the warm-up runs only once.
let effectsWarmed = false;

function lerp(a, b, t) { return a + (b - a) * t; }
function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }

function profileToState(profile) {
    const b = profile.brightness || NEUTRAL;
    const c = profile.contrast || NEUTRAL;
    return {
        factor: profile.factor || 0,
        br: b.r || 0, bg: b.g || 0, bb: b.b || 0,
        cr: c.r || 0, cg: c.g || 0, cb: c.b || 0,
    };
}

function profileName(profile) {
    // Keep profile names as static gettext calls so xgettext can extract them.
    switch (profile.name) {
    case 'Grayscale':
        return _('Grayscale');
    case 'Desaturated':
        return _('Desaturated');
    case 'Sepia':
        return _('Sepia');
    default:
        return profile.name;
    }
}

function stateUsesDesat(s) {
    return s.factor !== 0;
}

function stateUsesBC(s) {
    return BC_STATE_KEYS.some(k => s[k] !== 0);
}

function stateUsesEffects(s) {
    return stateUsesDesat(s) || stateUsesBC(s);
}

function createDesatEffect() {
    return new Clutter.DesaturateEffect({ factor: 0 });
}

function createBrightnessContrastEffect() {
    return new Clutter.BrightnessContrastEffect();
}

const MonochromeToggle = GObject.registerClass(
    class MonochromeToggle extends QuickMenuToggle {
        _init(settings) {
            super._init({
                title: _('Tint'),
                iconName: ICON_NAME,
                toggleMode: true,
            });

            this._settings = settings;
            this._state = { ...NEUTRAL };
            this._scratch = { ...NEUTRAL };
            this._desatEffect = null;
            this._bcEffect = null;
            this._desatAttached = false;
            this._bcAttached = false;
            this._animationId = 0;

            this.menu.setHeader(ICON_NAME, _('Tint'));
            this._profileSection = new PopupMenu.PopupMenuSection();
            this.menu.addMenuItem(this._profileSection);
            this._profileItems = {};
            this._buildProfileItems();

            this.checked = this._settings.get_boolean(SETTINGS_KEY_ACTIVE);
            this._rebuildEffects(this._targetState());
            if (this.checked)
                effectsWarmed = true;
            this._updateSubtitle();

            this._activeChangedId = this._settings.connect(
                `changed::${SETTINGS_KEY_ACTIVE}`,
                () => {
                    const active = this._settings.get_boolean(SETTINGS_KEY_ACTIVE);
                    if (this.checked !== active)
                        this.checked = active;
                });
            this._profileChangedId = this._settings.connect(
                `changed::${SETTINGS_KEY_PROFILE}`,
                () => {
                    this._updateOrnaments();
                    this._updateSubtitle();
                    this._animateToTarget();
                });

            this._checkedChangedId = this.connect('notify::checked', () => {
                if (this._settings.get_boolean(SETTINGS_KEY_ACTIVE) !== this.checked)
                    this._settings.set_boolean(SETTINGS_KEY_ACTIVE, this.checked);
                this._animateToTarget();
                this._updateSubtitle();
            });

            if (!this.checked)
                this._scheduleEffectWarmup();
        }

        _buildProfileItems() {
            const currentKey = this._settings.get_string(SETTINGS_KEY_PROFILE);
            for (const [key, profile] of Object.entries(DEFAULT_PROFILES)) {
                const item = new PopupMenu.PopupMenuItem(profileName(profile));
                if (key === currentKey)
                    item.setOrnament(PopupMenu.Ornament.DOT);
                item.connect('activate', () => {
                    this._settings.set_string(SETTINGS_KEY_PROFILE, key);
                    this.checked = true;
                });
                this._profileItems[key] = item;
                this._profileSection.addMenuItem(item);
            }
        }

        _updateOrnaments() {
            const currentKey = this._settings.get_string(SETTINGS_KEY_PROFILE);
            for (const [key, item] of Object.entries(this._profileItems))
                item.setOrnament(key === currentKey ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        }

        _updateSubtitle() {
            this.subtitle = this.checked ? profileName(this._getCurrentProfile()) : null;
        }

        _getCurrentProfile() {
            const key = this._settings.get_string(SETTINGS_KEY_PROFILE);
            return DEFAULT_PROFILES[key] || DEFAULT_PROFILES[DEFAULT_PROFILE_KEY];
        }

        _targetState() {
            if (!this.checked) return NEUTRAL;
            return profileToState(this._getCurrentProfile());
        }

        _applyState(s) {
            Object.assign(this._state, s);
            this._desatEffect.factor = s.factor;
            this._bcEffect.set_brightness_full(s.br, s.bg, s.bb);
            this._bcEffect.set_contrast_full(s.cr, s.cg, s.cb);
        }

        _createEffects() {
            this._desatEffect = createDesatEffect();
            this._bcEffect = createBrightnessContrastEffect();
        }

        _clearEffects() {
            this._desatEffect = null;
            this._bcEffect = null;
        }

        _attachEffects({ bc, desat }) {
            // Attach effects only while they change the rendered output. A neutral
            // OffscreenEffect still routes shell paints through an FBO chain, which can
            // confuse Mutter's damage tracking during scene animations such as wallpaper
            // crossfades. The FBO may then keep stale desktop pixels until a full repaint.
            //
            // Add brightness/contrast before desaturation. Clutter applies the later
            // effect innermost, so this order tints the desaturated output.
            let changed = false;
            if (bc && !this._bcAttached) {
                Main.uiGroup.add_effect_with_name(BC_NAME, this._bcEffect);
                this._bcAttached = true;
                changed = true;
            }
            if (desat && !this._desatAttached) {
                Main.uiGroup.add_effect_with_name(DESAT_NAME, this._desatEffect);
                this._desatAttached = true;
                changed = true;
            }
            if (changed)
                Main.uiGroup.queue_redraw();
        }

        _detachEffects() {
            let changed = false;
            if (this._desatAttached) {
                Main.uiGroup.remove_effect(this._desatEffect);
                this._desatAttached = false;
                changed = true;
            }
            if (this._bcAttached) {
                Main.uiGroup.remove_effect(this._bcEffect);
                this._bcAttached = false;
                changed = true;
            }
            if (changed)
                Main.uiGroup.queue_redraw();
        }

        _rebuildEffects(state, { forceBC = false, forceDesat = false } = {}) {
            this._detachEffects();
            this._clearEffects();
            this._createEffects();
            this._applyState(state);
            this._attachEffects({
                bc: forceBC || stateUsesBC(state),
                desat: forceDesat || stateUsesDesat(state),
            });
        }

        _stopAnimation() {
            if (this._animationId) {
                GLib.source_remove(this._animationId);
                this._animationId = 0;
                return true;
            }
            return false;
        }

        _warmState({ forceBC, forceDesat }) {
            return {
                ...NEUTRAL,
                factor: forceDesat ? PREWARM.factor : 0,
                br: forceBC ? PREWARM.br : 0,
                cr: forceBC ? PREWARM.cr : 0,
            };
        }

        _scheduleEffectWarmup() {
            if (effectsWarmed || this._animationId)
                return;

            this._animationId = GLib.timeout_add(GLib.PRIORITY_LOW, EFFECT_PREWARM_DELAY_MS, () => {
                this._animationId = 0;

                if (effectsWarmed || this.checked)
                    return GLib.SOURCE_REMOVE;

                this._warmUpEffects({
                    forceBC: true,
                    forceDesat: true,
                    onComplete: () => this._rebuildEffects(NEUTRAL),
                });
                return GLib.SOURCE_REMOVE;
            });
        }

        _warmUpEffects({ forceBC, forceDesat, onComplete }) {
            let framesLeft = EFFECT_WARMUP_FRAMES;

            // Render a nearly neutral effect chain before the first visible transition.
            // A tiny non-zero value exercises shader setup without producing a visible
            // tint, so one-time setup is not counted as elapsed animation time.
            this._rebuildEffects(this._warmState({ forceBC, forceDesat }), {
                forceBC,
                forceDesat,
            });

            this._animationId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_MS, () => {
                Main.uiGroup.queue_redraw();
                framesLeft -= 1;

                if (framesLeft > 0)
                    return GLib.SOURCE_CONTINUE;

                this._animationId = 0;
                effectsWarmed = true;
                onComplete();
                return GLib.SOURCE_REMOVE;
            });
        }

        _startAnimation(start, end) {
            const startTime = GLib.get_monotonic_time();
            const durationUs = TRANSITION_MS * 1000;

            // Drive the animation from the GLib main loop because Mutter may pause the
            // frame clock on an idle Wayland desktop. Each tick updates the effect
            // properties and queues a redraw so the next frame is scheduled.
            this._animationId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_MS, () => {
                const elapsed = GLib.get_monotonic_time() - startTime;
                const t = Math.min(elapsed / durationUs, 1);
                const eased = easeOutCubic(t);

                const s = this._scratch;
                for (const k of STATE_KEYS) s[k] = lerp(start[k], end[k], eased);
                this._applyState(s);
                Main.uiGroup.queue_redraw();

                if (t >= 1) {
                    this._animationId = 0;
                    this._rebuildEffects(end);
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });
        }

        _animateToTarget() {
            const start = { ...this._state };
            const end = this._targetState();
            const stoppedAnimation = this._stopAnimation();

            if (STATE_KEYS.every(k => start[k] === end[k])) {
                if (stoppedAnimation)
                    this._rebuildEffects(end);
                return;
            }

            // Attach any effect used by either endpoint before the first animation
            // tick so fade-ins are visible and fade-outs stay attached until neutral.
            const forceBC = stateUsesBC(start) || stateUsesBC(end);
            const forceDesat = stateUsesDesat(start) || stateUsesDesat(end);
            if (!effectsWarmed && !stateUsesEffects(start) && (forceBC || forceDesat)) {
                this._warmUpEffects({
                    forceBC,
                    forceDesat,
                    onComplete: () => {
                        this._rebuildEffects(start, { forceBC, forceDesat });
                        this._startAnimation(start, end);
                    },
                });
                return;
            }

            this._rebuildEffects(start, {
                forceBC,
                forceDesat,
            });
            this._startAnimation(start, end);
        }

        destroy() {
            this._stopAnimation();
            if (this._activeChangedId) {
                this._settings.disconnect(this._activeChangedId);
                this._activeChangedId = 0;
            }
            if (this._profileChangedId) {
                this._settings.disconnect(this._profileChangedId);
                this._profileChangedId = 0;
            }
            if (this._checkedChangedId) {
                this.disconnect(this._checkedChangedId);
                this._checkedChangedId = 0;
            }
            this._detachEffects();
            this._clearEffects();
            if (this._profileSection) {
                this._profileSection.destroy();
                this._profileSection = null;
            }
            this._profileItems = null;
            super.destroy();
        }
    });

const MonochromeIndicator = GObject.registerClass(
    class MonochromeIndicator extends SystemIndicator {
        _init(settings) {
            super._init();
            this._toggle = new MonochromeToggle(settings);
            this.quickSettingsItems.push(this._toggle);
        }
    });

export default class MonochromeToggleExtension extends Extension {
    enable() {
        this._indicator = new MonochromeIndicator(this.getSettings());
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        if (this._indicator) {
            this._indicator.quickSettingsItems.forEach(item => item.destroy());
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}
