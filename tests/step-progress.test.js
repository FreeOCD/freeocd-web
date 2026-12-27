import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activateStep, initStepProgress, initStepProgressUI, renderStepPreview, updateStepProgress } from '../public/js/ui/step-progress.js';

class Element {
    constructor(tagName) {
        this.tagName = tagName;
        this.children = [];
        this.classList = { add: vi.fn() };
        this.style = {};
    }

    set innerHTML(_) {
        throw new Error('Step rendering must not parse HTML');
    }

    append(...elements) {
        this.children.push(...elements);
    }

    appendChild(element) {
        this.append(element);
    }

    replaceChildren(...elements) {
        this.children = elements;
    }
}

let elements;

beforeEach(() => {
    vi.stubGlobal('document', { createElement: (tagName) => new Element(tagName) });
    elements = {
        stepList: new Element('ol'),
        stepProgress: new Element('div'),
        stepPreview: new Element('div'),
        stepPreviewList: new Element('div')
    };
    initStepProgressUI({ elements });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('Step progress rendering', () => {
    it.each([[NaN, 0], [-10, 0], [125, 100], [Infinity, 0], [50, 50]])('renders and reports progress %s as %s', (input, expected) => {
        const onStepUpdate = vi.fn();
        initStepProgressUI({ elements, onStepUpdate });
        initStepProgress(['Flash']);
        const step = elements.stepList.children[0];
        const [, content] = step.children;
        const [, bar, text] = content.children;
        const [fill] = bar.children;
        const byId = new Map([step, fill, text].map(element => [element.id, element]));
        globalThis.document.getElementById = id => byId.get(id);
        activateStep(0);
        updateStepProgress(0, input);
        expect(fill.style.width).toBe(`${expected}%`);
        expect(text.textContent).toMatch(new RegExp(`^${expected}%`));
        expect(onStepUpdate).toHaveBeenLastCalledWith('Flash', expected);
    });

    it('renders a label containing markup literally in the preview and live step', () => {
        const label = '<img src=x>';
        renderStepPreview(['Connect', label]);
        expect(elements.stepPreviewList.children.map((element) => element.textContent))
            .toEqual(['1. Connect', '→', `2. ${label}`]);

        initStepProgress(['Connect', label]);
        const [indicator, content] = elements.stepList.children[1].children;
        const [name, bar, progressText] = content.children;
        expect(indicator.textContent).toBe('2');
        expect(name.tagName).toBe('span');
        expect(name.textContent).toBe(label);
        expect(name.children).toEqual([]);
        expect(bar.children[0].id).toBe('step-fill-1');
        expect(progressText.id).toBe('step-text-1');
    });

    it('replaces old preview and live steps when rendering an empty list', () => {
        renderStepPreview(['Connect']);
        initStepProgress(['Connect']);
        renderStepPreview([]);
        initStepProgress([]);
        expect(elements.stepPreviewList.children).toEqual([]);
        expect(elements.stepList.children).toEqual([]);
    });
});
