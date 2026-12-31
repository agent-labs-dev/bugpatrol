import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { observeDom, observeVisibleText, resolveTarget } from './dom.js';
import { openAllowed, WebDriver } from './web.js';

let browser: Browser;
let context: BrowserContext;
let page: Page;

class FixtureDriver extends WebDriver {
  bind(browserValue: Browser, contextValue: BrowserContext, pageValue: Page): void {
    this.browser = browserValue;
    this.context = contextValue;
    this.page = pageValue;
  }
}

beforeAll(async () => {
  browser = await chromium.launch();
  context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  page = await context.newPage();
  await page.setContent(`
    <label for="email">Email address</label>
    <input id="email" type="email" value="before">
    <label>Unbound note</label>
    <label>Middle name <input id="middle"></label>
    <input data-testid="secret" type="password" value="not-a-secret" aria-label="Password">
    <input placeholder="Search things">
    <button data-testid="save">Save</button>
    <button>Save</button>
    <h1>Dashboard</h1>
    <div role="button" aria-label="More options">...</div>
    <button aria-label="Message from Nebula: Bug Patrol asked: Write a short email inviting our beta testers. Message from Nebula: Bug Patrol asked: Write a short email inviting our beta testers. Message from Nebula: Bug Patrol asked: Write a short email inviting our beta testers. Message from Nebula: Bug Patrol asked: Write a short email inviting our beta testers. Heard: done">Row</button>
  `);
});

afterAll(async () => {
  await browser?.close();
});

describe('DOM driver', () => {
  it('records document-order refs, accessible names, safe values, and unique selectors', async () => {
    const elements = await observeDom(page);
    expect(elements.map((element) => element.ref)).toEqual(elements.map((_, index) => `e${index + 1}`));
    expect(elements.find((element) => element.selector === '#email')?.name).toBe('Email address');
    expect(elements.find((element) => element.testId === 'secret')).toMatchObject({
      name: 'Password',
      value: '••••',
    });
    expect(elements.filter((element) => element.name === 'Email address')).toHaveLength(1);
    expect(elements.filter((element) => element.name === 'Middle name')).toHaveLength(1);
    expect(elements.find((element) => element.name === 'Unbound note')?.role).toBe('label');
    expect(elements.find((element) => element.name === 'Search things')?.role).toBe('textbox');
    expect(elements.find((element) => element.name === 'Dashboard')?.role).toBe('heading');
    for (const element of elements) expect(await page.locator(element.selector!).count()).toBe(1);
  });

  it('keeps the whole accessible name of a long label', async () => {
    const elements = await observeDom(page);
    const long = elements.find((element) => element.name.startsWith('Message from Nebula'));
    expect(long?.name.length).toBeGreaterThan(300);
    expect(long?.name.endsWith('Heard: done')).toBe(true);
  });

  it('names buttons from associated labels via for or wrapping', async () => {
    const labelPage = await context.newPage();
    try {
      await labelPage.setContent(`
        <label for="ambient-mic"><span>Microphone</span> <span>Hear through a microphone</span></label>
        <button id="ambient-mic" type="button" role="switch" aria-checked="true"></button>
        <label>Camera <button id="ambient-camera" type="button" role="switch" aria-checked="false"></button></label>
        <label>Wrapped state <button id="wrapped-state" type="button">On</button></label>
        <label for="ambient-screen">Screen <button id="screen-help" type="button" aria-label="Help for Screen">?</button></label>
        <button id="ambient-screen" type="button" role="switch" aria-checked="true"></button>
        <label for="hidden-desc-btn">System audio<span hidden> Hidden description</span><span aria-hidden="true"> Decorative</span></label>
        <button id="hidden-desc-btn" type="button" role="switch" aria-checked="true"></button>
        <label for="hidden-label-btn" hidden>Hidden label mic</label>
        <button id="hidden-label-btn" type="button" role="switch" aria-checked="true"></button>
        <span id="help-both-name">Help for Display</span>
        <label for="both-attrs-btn">Display <button type="button" aria-label="Help" aria-labelledby="help-both-name">?</button></label>
        <button id="both-attrs-btn" type="button" role="switch" aria-checked="true"></button>
        <span id="help-visible-ref">Help<span hidden> obsolete</span></span>
        <label for="visible-ref-btn">Audio <button type="button" aria-labelledby="help-visible-ref">?</button></label>
        <button id="visible-ref-btn" type="button" role="switch" aria-checked="true"></button>
        <label for="contents-label-btn" style="display:contents">Contents mic<span hidden> obsolete</span></label>
        <button id="contents-label-btn" type="button" role="switch" aria-checked="true"></button>
        <span id="help-contents-ref" style="display:contents">Help<span hidden> obsolete</span></span>
        <label for="contents-ref-btn">Contents audio <button type="button" aria-labelledby="help-contents-ref">?</button></label>
        <button id="contents-ref-btn" type="button" role="switch" aria-checked="true"></button>
        <div style="display:none"><label for="ancestor-hidden-btn">Ancestor hidden</label></div>
        <button id="ancestor-hidden-btn" type="button" role="switch" aria-checked="true"></button>
        <label>First field <input id="first-field"> <button id="clear-field" type="button">Clear</button></label>
        <label for="blank-label-btn">   </label><button id="blank-label-btn" type="button">Fallback name</button>
        <label>Hidden trigger <button id="hidden-btn" type="button" hidden></button></label>
      `);
      const elements = await observeDom(labelPage);

      expect(elements.find((element) => element.selector === '#ambient-mic')).toMatchObject({
        role: 'switch',
        name: 'Microphone Hear through a microphone',
        checked: true,
        interactive: true,
      });
      expect(
        await labelPage.getByRole('switch', { name: 'Microphone Hear through a microphone', exact: true }).count(),
      ).toBe(1);
      expect(elements.filter((element) => element.name.includes('Microphone'))).toHaveLength(1);

      expect(elements.find((element) => element.selector === '#ambient-camera')).toMatchObject({
        role: 'switch',
        name: 'Camera',
        checked: false,
        interactive: true,
      });
      expect(await labelPage.getByRole('switch', { name: 'Camera', exact: true }).count()).toBe(1);
      expect(elements.filter((element) => element.name === 'Camera')).toHaveLength(1);

      expect(elements.find((element) => element.selector === '#wrapped-state')).toMatchObject({
        role: 'button',
        name: 'Wrapped state',
        interactive: true,
      });
      expect(await labelPage.getByRole('button', { name: 'Wrapped state', exact: true }).count()).toBe(1);

      expect(elements.find((element) => element.selector === '#ambient-screen')).toMatchObject({
        role: 'switch',
        name: 'Screen Help for Screen',
        checked: true,
        interactive: true,
      });
      expect(await labelPage.getByRole('switch', { name: 'Screen Help for Screen', exact: true }).count()).toBe(1);
      expect(elements.find((element) => element.selector === '#screen-help')).toMatchObject({
        role: 'button',
        name: 'Help for Screen',
        interactive: true,
      });

      expect(elements.find((element) => element.selector === '#hidden-desc-btn')).toMatchObject({
        role: 'switch',
        name: 'System audio',
        checked: true,
        interactive: true,
      });
      expect(await labelPage.getByRole('switch', { name: 'System audio', exact: true }).count()).toBe(1);

      expect(elements.find((element) => element.selector === '#hidden-label-btn')).toMatchObject({
        role: 'switch',
        name: 'Hidden label mic',
        checked: true,
        interactive: true,
      });
      expect(await labelPage.getByRole('switch', { name: 'Hidden label mic', exact: true }).count()).toBe(1);

      expect(elements.find((element) => element.selector === '#both-attrs-btn')).toMatchObject({
        role: 'switch',
        name: 'Display Help for Display',
        checked: true,
        interactive: true,
      });
      expect(await labelPage.getByRole('switch', { name: 'Display Help for Display', exact: true }).count()).toBe(1);

      expect(elements.find((element) => element.selector === '#visible-ref-btn')).toMatchObject({
        role: 'switch',
        name: 'Audio Help',
        checked: true,
        interactive: true,
      });
      expect(await labelPage.getByRole('switch', { name: 'Audio Help', exact: true }).count()).toBe(1);

      expect(elements.find((element) => element.selector === '#contents-label-btn')).toMatchObject({
        role: 'switch',
        name: 'Contents mic',
        checked: true,
        interactive: true,
      });
      expect(await labelPage.getByRole('switch', { name: 'Contents mic', exact: true }).count()).toBe(1);

      expect(elements.find((element) => element.selector === '#contents-ref-btn')).toMatchObject({
        role: 'switch',
        name: 'Contents audio Help',
        checked: true,
        interactive: true,
      });
      expect(await labelPage.getByRole('switch', { name: 'Contents audio Help', exact: true }).count()).toBe(1);

      expect(elements.find((element) => element.selector === '#ancestor-hidden-btn')).toMatchObject({
        role: 'switch',
        name: 'Ancestor hidden',
        checked: true,
        interactive: true,
      });
      expect(await labelPage.getByRole('switch', { name: 'Ancestor hidden', exact: true }).count()).toBe(1);

      expect(elements.find((element) => element.selector === '#clear-field')).toMatchObject({
        role: 'button',
        name: 'Clear',
        interactive: true,
      });

      expect(elements.find((element) => element.selector === '#blank-label-btn')).toMatchObject({
        role: 'button',
        name: 'Fallback name',
        interactive: true,
      });

      expect(elements.find((element) => element.name === 'Hidden trigger')).toMatchObject({
        role: 'label',
        interactive: true,
      });
    } finally {
      await labelPage.close();
    }
  });

  it.each([
    ['output', '<label>Total <output id="total">42</output></label>', 'Total 42'],
    [
      'progress',
      '<label>Upload progress <progress id="upload" value="3" max="10"></progress></label>',
      'Upload progress',
    ],
    ['meter', '<label>Disk level <meter id="disk" value="3" max="5"></meter></label>', 'Disk level'],
  ] as const)('keeps a label wrapping a visible %s element', async (tag, html, expectedName) => {
    const labelPage = await context.newPage();
    try {
      await labelPage.setContent(`
        ${html}
        <label>Hidden ${tag} <${tag} style="display:none">${tag === 'output' ? '7' : ''}</${tag}></label>
        <label for="linked-${tag}">Linked ${tag}</label>
        <${tag} id="linked-${tag}">${tag === 'output' ? '9' : ''}</${tag}>
      `);
      const elements = await observeDom(labelPage);

      expect(elements.find((element) => element.name === expectedName)).toMatchObject({
        role: 'label',
        interactive: false,
      });
      expect(elements.find((element) => element.name === `Hidden ${tag}`)).toMatchObject({
        role: 'label',
        interactive: false,
      });
      expect(elements.find((element) => element.name === `Linked ${tag}`)).toMatchObject({
        role: 'label',
        interactive: false,
      });
    } finally {
      await labelPage.close();
    }
  });

  it('preserves hidden descendants in content-visibility:hidden and visibility:collapse naming roots', async () => {
    const hiddenRootPage = await context.newPage();
    try {
      await hiddenRootPage.setContent(`
        <div style="content-visibility:hidden">
          <label for="cv-label-btn">Microphone<span hidden> obsolete</span></label>
          <span id="cv-ref">Help<span hidden> obsolete</span></span>
        </div>
        <button id="cv-label-btn" type="button" role="switch" aria-checked="true"></button>
        <label for="cv-ref-btn">Audio <button type="button" aria-labelledby="cv-ref">?</button></label>
        <button id="cv-ref-btn" type="button" role="switch" aria-checked="true"></button>

        <label for="cv-self-btn" style="content-visibility:hidden">Direct<span hidden> obsolete</span></label>
        <button id="cv-self-btn" type="button" role="switch" aria-checked="true"></button>

        <label for="vc-label-btn" style="visibility:collapse">Speaker<span hidden> obsolete</span></label>
        <button id="vc-label-btn" type="button" role="switch" aria-checked="true"></button>

        <span id="vc-ref" style="visibility:collapse">Guide<span hidden> obsolete</span></span>
        <label for="vc-ref-btn">Video <button type="button" aria-labelledby="vc-ref">?</button></label>
        <button id="vc-ref-btn" type="button" role="switch" aria-checked="true"></button>

        <label for="vc-desc-btn">Alerts<span style="visibility:collapse"> collapsed</span></label>
        <button id="vc-desc-btn" type="button" role="switch" aria-checked="true"></button>
      `);
      const elements = await observeDom(hiddenRootPage);

      for (const [selector, expected] of [
        ['#cv-label-btn', 'Microphone obsolete'],
        ['#cv-ref-btn', 'Audio Help obsolete'],
        ['#cv-self-btn', 'Direct'],
        ['#vc-label-btn', 'Speaker obsolete'],
        ['#vc-ref-btn', 'Video Guide obsolete'],
        ['#vc-desc-btn', 'Alerts'],
      ] as const) {
        expect(await hiddenRootPage.getByRole('switch', { name: expected, exact: true }).count()).toBe(1);
        expect(elements.find((element) => element.selector === selector)?.name).toBe(expected);
      }
    } finally {
      await hiddenRootPage.close();
    }
  });

  it('preserves word boundaries at <br> inside associated button labels', async () => {
    const breakPage = await context.newPage();
    try {
      await breakPage.setContent(`
        <label for="br-explicit">Microphone<br>Hear through a microphone</label>
        <button id="br-explicit" type="button"></button>
        <label>Camera<br>See through a camera<button id="br-wrap" type="button"></button></label>
        <label for="br-hidden">Audio<br hidden>Line two</label>
        <button id="br-hidden" type="button"></button>
        <label for="br-hidden-root" hidden>Speaker<br>Output</label>
        <button id="br-hidden-root" type="button"></button>
        <label for="br-named">Alerts<br aria-label="Pause">Queue</label>
        <button id="br-named" type="button"></button>
        <label for="br-only"><br></label>
        <button id="br-only" type="button">Fallback label</button>
      `);
      const elements = await observeDom(breakPage);

      for (const [selector, expected] of [
        ['#br-explicit', 'Microphone Hear through a microphone'],
        ['#br-wrap', 'Camera See through a camera'],
        ['#br-hidden', 'Audio Line two'],
        ['#br-hidden-root', 'Speaker Output'],
        ['#br-named', 'Alerts Pause Queue'],
      ] as const) {
        expect(await breakPage.getByRole('button', { name: expected, exact: true }).count()).toBe(1);
        expect(elements.find((element) => element.selector === selector)?.name).toBe(expected);
      }
      expect(elements.find((element) => element.selector === '#br-only')).toMatchObject({
        role: 'button',
        name: 'Fallback label',
        interactive: true,
      });
    } finally {
      await breakPage.close();
    }
  });

  it('reads computed accessible names and plain text without exposing hidden text', async () => {
    const snapshotPage = await context.newPage();
    try {
      const name = `${'Message from Nebula: '.repeat(14)}the whole accessible name`;
      await snapshotPage.setContent(`
        <div aria-label="Generic container">Heard: a plain response</div>
        <span hidden id="name">${name}</span>
        <button aria-labelledby="name">Open</button>
        <div aria-hidden="true">Hidden evidence</div>
        <input type="password" aria-label="Password" value="sensitive-password">
        <input type="password" role="button" aria-label="Alternate password" value="another-password">
        <input aria-label="One character" value="a">
        <input readonly value="private readonly value">
        <textarea disabled>private disabled value</textarea>
        <button aria-label="Save data">Save</button>
        <textarea aria-label="Notes" style="position:absolute;top:4000px">private textarea text</textarea>
        <div contenteditable>private editable <b>fragment</b></div>
        <label>Account <input value="primary account"><input value="private wrapped account"></label>
        <label>Safe label <input value="another private value"></label>
        <input id="supplied-value" value="private input value">
        <button aria-labelledby="supplied-value">Read supplied value</button>
        <input hidden id="hidden-value" value="private hidden value">
        <span id="hidden-prefix">Prefix</span>
        <button aria-labelledby="hidden-prefix hidden-value">Read hidden value</button>
      `);
      const driver = new FixtureDriver({ url: '', viewport: { width: 800, height: 600 } });
      driver.bind(browser, context, snapshotPage);

      const snapshot = await driver.accessibilitySnapshot();

      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name }));
      const container = snapshot.find((node) => node.name === 'Generic container');
      expect(container?.role).toBe('generic');
      expect(snapshot).toContainEqual(
        expect.objectContaining({ parentId: container?.id, role: 'StaticText', name: 'Heard: a plain response' }),
      );
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'textbox', name: 'Password' }));
      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain('Hidden evidence');
      expect(serialized).not.toContain('sensitive-password');
      expect(serialized).not.toContain('another-password');
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: 'Save data' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'textbox', name: 'Notes' }));
      expect(serialized).not.toContain('private textarea text');
      expect(serialized).not.toContain('private readonly value');
      expect(serialized).not.toContain('private disabled value');
      expect(serialized).not.toContain('private editable');
      expect(serialized).not.toContain('fragment');
      expect(serialized).not.toContain('private input value');
      expect(serialized).not.toContain('private hidden value');
      expect(serialized).not.toContain('private wrapped account');
      expect(serialized).not.toContain('another private value');
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'textbox', name: 'Safe label' }));
    } finally {
      await snapshotPage.close();
    }
  });

  it('keeps selection labels but withholds derived selection and date/time input values', async () => {
    const snapshotPage = await context.newPage();
    try {
      await snapshotPage.setContent(`
        <span id="selection">Pick <select><option selected>Selected option</option><option>Other option</option></select></span>
        <button aria-labelledby="selection">Open selection</button>
        <span hidden id="hidden-selection"><select><option value="" selected>Hidden selected value</option></select></span>
        <button aria-labelledby="hidden-selection">Open hidden selection</button>
        <input type="date" aria-label="Departure day" value="2026-12-07">
        <input type="time" aria-label="Departure time" value="13:47">
        <input type="datetime-local" aria-label="Arrival" value="2027-01-12T16:58">
        <p>Year 2026</p>
      `);
      const driver = new FixtureDriver({ url: '', viewport: { width: 800, height: 600 } });
      driver.bind(browser, context, snapshotPage);

      const snapshot = await driver.accessibilitySnapshot();

      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'option', name: 'Selected option' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'option', name: 'Other option' }));
      expect(snapshot.filter(({ role, name }) => role === 'button' && name === '[redacted]')).toHaveLength(2);
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'Date', name: 'Departure day' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'InputTime', name: 'Departure time' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'DateTime', name: 'Arrival' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'StaticText', name: 'Year 2026' }));
      const textNames = snapshot.filter(({ role }) => role === 'StaticText').map(({ name }) => name);
      for (const value of ['07', '12', '2026', '13', '47', '01', '2027', '16', '58']) {
        expect(textNames).not.toContain(value);
      }
      expect(JSON.stringify(snapshot)).not.toContain('Hidden selected value');
    } finally {
      await snapshotPage.close();
    }
  });

  it('preserves a wrapped select label and masks names derived from a selected ARIA option', async () => {
    const snapshotPage = await context.newPage();
    try {
      await snapshotPage.setContent(`
        <label id="city-label">Delivery city <select><option value="" selected>Select a city</option></select></label>
        <label id="other-label">Delivery area <select><option selected>Area</option></select>
          <input hidden value="private second field">
        </label>
        <span id="wrap">Pick <span role="listbox"><span role="option" aria-selected="true">Synthetic selection</span></span></span>
        <button aria-labelledby="wrap">Read</button>
      `);
      const driver = new FixtureDriver({ url: '', viewport: { width: 800, height: 600 } });
      driver.bind(browser, context, snapshotPage);

      const snapshot = await driver.accessibilitySnapshot();

      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'combobox', name: 'Delivery city' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'combobox', name: '[redacted]' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'option', name: 'Select a city' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'option', name: 'Synthetic selection' }));
      const button = snapshot.find(({ role }) => role === 'button');
      expect(button?.name).toBe('[redacted]');
    } finally {
      await snapshotPage.close();
    }
  });

  it('redacts contents-derived rich text names while keeping explicit labels', async () => {
    const snapshotPage = await context.newPage();
    try {
      await snapshotPage.setContent(`
        <div contenteditable>
          <h2>Private heading</h2>
          <a href="#">Private link text</a>
          <a href="#" aria-label="Public link label">Private labeled link text</a>
        </div>
      `);
      const driver = new FixtureDriver({ url: '', viewport: { width: 800, height: 600 } });
      driver.bind(browser, context, snapshotPage);

      const snapshot = await driver.accessibilitySnapshot();

      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'heading', name: '[redacted]' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'link', name: '[redacted]' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'link', name: 'Public link label' }));
      expect(JSON.stringify(snapshot)).not.toContain('Private');
    } finally {
      await snapshotPage.close();
    }
  });

  it('redacts names that reference editable text while keeping referenced explicit labels', async () => {
    const snapshotPage = await context.newPage();
    try {
      await snapshotPage.setContent(`
        <div contenteditable>
          <h2 id="heading">Private heading text</h2>
          <h2 id="authored" aria-label="Public heading label">Private labeled heading</h2>
          <span id="wrapper"><h2>Private nested text</h2></span>
        </div>
        <button aria-labelledby="heading">Read heading</button>
        <button aria-labelledby="authored">Read labeled heading</button>
        <button aria-labelledby="wrapper">Read wrapper</button>
        <div contenteditable hidden>
          <h2 id="hidden-heading">Private hidden heading</h2>
          <h2 id="hidden-authored" aria-label="Public hidden heading label">Private hidden labeled heading</h2>
          <h2 id="hidden-child"><span aria-label="Public child label">Private child text</span></h2>
          <h2 id="hidden-unrelated">Private unrelated text<script aria-label="Private unrelated text"></script></h2>
          <h2 id="hidden-mixed">Private mixed text <span aria-label="Public mixed label">Child text</span></h2>
          <h2 id="duplicate" aria-label="Public first label">Private first text</h2>
          <h2 id="duplicate">Private second text</h2>
          <h2 id="island" contenteditable="false">Public noneditable heading</h2>
          <svg><text id="editable-svg-text">Private editable SVG text</text></svg>
          <h2 data-testid="idless-hidden-label">Private IDL heading text</h2>
          <div contenteditable="false">
            <svg><text id="noneditable-svg-text">Public noneditable SVG text</text></svg>
          </div>
        </div>
        <button aria-labelledby="hidden-heading">Read hidden heading</button>
        <button aria-labelledby="hidden-authored">Read labeled hidden heading</button>
        <button aria-labelledby="hidden-child">Read hidden child</button>
        <button aria-labelledby="hidden-unrelated">Read hidden unrelated label</button>
        <button aria-labelledby="hidden-mixed">Read mixed label</button>
        <button aria-labelledby="duplicate">Read first label</button>
        <button aria-labelledby="island">Read noneditable heading</button>
        <button aria-labelledby="editable-svg-text">Read editable SVG text</button>
        <button aria-labelledby="noneditable-svg-text">Read noneditable SVG text</button>
        <h2 data-testid="idless-visible-label" aria-label="Public IDL label">Visible heading</h2>
        <button data-testid="idless-hidden-button">Read IDL heading</button>
        <button data-testid="idless-visible-button">Read public IDL heading</button>
      `);
      await snapshotPage.evaluate(() => {
        for (const variant of ['hidden', 'visible']) {
          const button = document.querySelector(`[data-testid="idless-${variant}-button"]`)!;
          button.ariaLabelledByElements = [document.querySelector(`[data-testid="idless-${variant}-label"]`)!];
        }
      });
      const driver = new FixtureDriver({ url: '', viewport: { width: 800, height: 600 } });
      driver.bind(browser, context, snapshotPage);

      const snapshot = await driver.accessibilitySnapshot();

      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: 'Public heading label' }));
      expect(snapshot).not.toContainEqual(
        expect.objectContaining({ role: 'button', name: 'Public hidden heading label' }),
      );
      expect(snapshot).not.toContainEqual(expect.objectContaining({ role: 'button', name: 'Public child label' }));
      expect(snapshot).not.toContainEqual(expect.objectContaining({ role: 'button', name: 'Public first label' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: 'Public noneditable heading' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: 'Public noneditable SVG text' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: 'Public IDL label' }));
      expect(JSON.stringify(snapshot)).not.toContain('Private IDL heading text');
      expect(JSON.stringify(snapshot)).not.toContain('Private editable SVG text');
      expect(JSON.stringify(snapshot)).not.toContain('Private unrelated text');
      expect(snapshot.filter(({ role, name }) => role === 'button' && name === '[redacted]')).toHaveLength(10);
      expect(JSON.stringify(snapshot)).not.toContain('Private');
    } finally {
      await snapshotPage.close();
    }
  });

  it('redacts editable references inside a closed shadow root', async () => {
    const snapshotPage = await context.newPage();
    try {
      await snapshotPage.setContent(`
        <span id="shadow-label" hidden>Public document label</span>
        <button aria-labelledby="shadow-label">Read document label</button>
        <div id="shadow-host"></div>
      `);
      await snapshotPage.evaluate(() => {
        const root = document.querySelector('#shadow-host')!.attachShadow({ mode: 'closed' });
        root.innerHTML = `
          <div contenteditable hidden><h2 id="shadow-label">Private closed shadow text</h2></div>
          <button aria-labelledby="shadow-label">Read shadow label</button>
          <h2 aria-label="Public visible shadow label" id="visible-label">Visible heading</h2>
          <button aria-labelledby="visible-label">Read visible shadow label</button>
        `;
      });
      const driver = new FixtureDriver({ url: '', viewport: { width: 800, height: 600 } });
      driver.bind(browser, context, snapshotPage);

      const snapshot = await driver.accessibilitySnapshot();

      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: 'Public document label' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: 'Public visible shadow label' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: '[redacted]' }));
      expect(JSON.stringify(snapshot)).not.toContain('Private closed shadow text');
    } finally {
      await snapshotPage.close();
    }
  });

  it.each(['open', 'closed'] as const)('redacts labels backed by a live field in a %s shadow root', async (mode) => {
    const snapshotPage = await context.newPage();
    try {
      await snapshotPage.setContent(`
        <span id="hidden-label" hidden><span id="shadow-host"></span></span>
        <button aria-labelledby="hidden-label">Read label</button>
      `);
      await snapshotPage.evaluate((mode) => {
        const root = document.querySelector('#shadow-host')!.attachShadow({ mode });
        root.innerHTML = '<span>Account <input value="initial account"></span>';
        root.querySelector('input')!.value = 'current private account';
      }, mode);
      const driver = new FixtureDriver({ url: '', viewport: { width: 800, height: 600 } });
      driver.bind(browser, context, snapshotPage);

      const snapshot = await driver.accessibilitySnapshot();

      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: '[redacted]' }));
      expect(JSON.stringify(snapshot)).not.toContain('current private account');
    } finally {
      await snapshotPage.close();
    }
  });

  it.each([
    ['textbox', 'text'],
    ['searchbox', 'text'],
    ['combobox', 'text'],
    ['combobox', 'aria-label'],
  ])('redacts labels backed by a custom %s %s value', async (role, source) => {
    const snapshotPage = await context.newPage();
    try {
      await snapshotPage.setContent(`
        <span id="hidden-label" hidden><span id="custom-field" role="${role}"></span></span>
        <button aria-labelledby="hidden-label">Read label</button>
      `);
      await snapshotPage.locator('#custom-field').evaluate((element, source) => {
        if (source === 'text') element.textContent = 'current private value';
        else element.setAttribute('aria-label', 'current private value');
      }, source);
      const driver = new FixtureDriver({ url: '', viewport: { width: 800, height: 600 } });
      driver.bind(browser, context, snapshotPage);

      const snapshot = await driver.accessibilitySnapshot();

      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: '[redacted]' }));
      expect(JSON.stringify(snapshot)).not.toContain('current private value');
    } finally {
      await snapshotPage.close();
    }
  });

  it('redacts hidden range values used as button names', async () => {
    const snapshotPage = await context.newPage();
    try {
      await snapshotPage.setContent(`
        <span id="hidden-slider" hidden>
          <span role="unknown slider" aria-valuenow="43" aria-valuetext="Private slider value"></span>
        </span>
        <button aria-labelledby="hidden-slider">Read slider</button>
        <span id="uppercase-slider" hidden>
          <span role="SLIDER" aria-valuetext="Private uppercase slider value"></span>
        </span>
        <button aria-labelledby="uppercase-slider">Read uppercase slider</button>
        <span id="hidden-meter" hidden><meter value="0.5"></meter></span>
        <button aria-labelledby="hidden-meter">Read meter</button>
        <span id="text-meter" hidden><meter aria-valuetext="Private meter value"></meter></span>
        <button aria-labelledby="text-meter">Read meter text</button>
        <span id="hidden-button" hidden>
          <span role="button slider" aria-valuenow="43">Public button label</span>
        </span>
        <button aria-labelledby="hidden-button">Read button label</button>
        <button aria-label="Independent label">Another button</button>
      `);
      const driver = new FixtureDriver({ url: '', viewport: { width: 800, height: 600 } });
      driver.bind(browser, context, snapshotPage);

      const snapshot = await driver.accessibilitySnapshot();

      expect(snapshot.filter(({ role, name }) => role === 'button' && name === '[redacted]')).toHaveLength(4);
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: 'Public button label' }));
      expect(snapshot).toContainEqual(expect.objectContaining({ role: 'button', name: 'Independent label' }));
      expect(JSON.stringify(snapshot)).not.toContain('Private');
      expect(snapshot.some(({ name }) => name === '0.5')).toBe(false);
    } finally {
      await snapshotPage.close();
    }
  });

  it('resolves locators in priority order and marks point fallback degraded', async () => {
    const byId = await resolveTarget(page, { testId: 'save', role: 'button', name: 'Other' });
    expect(await byId.locator?.getAttribute('data-testid')).toBe('save');
    const byRole = await resolveTarget(page, { testId: 'missing', role: 'button', name: 'Save' });
    expect(byRole.degraded).toBe(false);
    const byText = await resolveTarget(page, { text: 'Dashboard' });
    expect(await byText.locator?.textContent()).toBe('Dashboard');
    const byPoint = await resolveTarget(page, { testId: 'missing', point: { x: 12, y: 34 } });
    expect(byPoint).toMatchObject({ point: { x: 12, y: 34 }, degraded: true });
  });

  it('waits for a named target to render before falling back to its point', async () => {
    await page.evaluate(() => {
      setTimeout(() => {
        const field = document.createElement('input');
        field.setAttribute('aria-label', 'Late username');
        document.body.append(field);
      }, 700);
    });
    const late = { role: 'textbox', name: 'Late username', point: { x: 1, y: 1 } };
    expect(await resolveTarget(page, late)).toMatchObject({ degraded: true });
    const resolved = await resolveTarget(page, late, undefined, 3000);
    expect(resolved.degraded).toBe(false);
    expect(await resolved.locator?.getAttribute('aria-label')).toBe('Late username');
  });

  it('acts on refs and records stable locators without refs', async () => {
    const driver = new FixtureDriver({ url: '', viewport: { width: 800, height: 600 } });
    driver.bind(browser, context, page);
    const observation = await driver.observe();
    const input = observation.elements.find((element) => element.name === 'Email address')!;
    const typed = await driver.act({ kind: 'type', ref: input.ref, value: 'after' });
    expect(typed).toMatchObject({
      ok: true,
      step: {
        kind: 'type',
        target: { role: 'textbox', name: 'Email address', selector: '#email' },
      },
    });
    expect(JSON.stringify(typed.step)).not.toContain('"ref"');
    expect(await page.locator('#email').inputValue()).toBe('after');
    const appended = await driver.act({ kind: 'type', ref: input.ref, value: ' more', append: true });
    expect(await page.locator('#email').inputValue()).toBe('after more');
    expect(appended.step).toMatchObject({ kind: 'type', append: true });
    const save = observation.elements.find((element) => element.testId === 'save')!;
    const tapped = await driver.act({ kind: 'tap', ref: save.ref });
    expect(tapped).toMatchObject({ ok: true, step: { kind: 'tap', target: { testId: 'save' } } });
  });
});

describe('controls the explorer could not see or use', () => {
  let other: Page;
  let driver: FixtureDriver;

  beforeAll(async () => {
    other = await context.newPage();
    await other.setContent(`
      <details><summary>Shipping details</summary><p>Ships in 2 days</p></details>
      <button aria-expanded="false" aria-controls="more">More</button>
      <label for="photo" style="padding: 8px">Add photo</label>
      <input id="photo" type="file" accept="image/*" hidden>
      <input id="doc" type="file" aria-label="Attach document">
      <p id="files"></p>
      <button id="remove" onclick="document.getElementById('files').textContent = confirm('Remove it?') ? 'removed' : 'kept'">Remove</button>
      <button id="later" onclick="setTimeout(() => { document.getElementById('files').textContent = confirm('Delete later?') ? 'deleted' : 'spared'; }, 800)">Remove later</button>
      <script>
        for (const id of ['photo', 'doc'])
          document.getElementById(id).addEventListener('change', (event) => {
            const file = event.target.files[0];
            document.getElementById('files').textContent = id + ':' + file.name + ':' + file.size;
          });
      </script>
    `);
    driver = new FixtureDriver({ url: 'http://app.test/', viewport: { width: 800, height: 600 } });
    driver.bind(browser, context, other);
  });

  it('lists disclosures with their state, and a label that stands in for a hidden file input', async () => {
    const elements = (await driver.observe()).elements;
    expect(elements.find((element) => element.name === 'Shipping details')).toMatchObject({
      interactive: true,
      expanded: false,
    });
    expect(elements.find((element) => element.name === 'More')?.expanded).toBe(false);
    expect(elements.find((element) => element.name === 'Add photo')?.interactive).toBe(true);
    expect(elements.find((element) => element.name === 'Attach document')?.role).toBe('button');
  });

  it('uploads a sample file through a file input or the control that opens the picker', async () => {
    let elements = (await driver.observe()).elements;
    const label = elements.find((element) => element.name === 'Add photo')!;
    const viaLabel = await driver.act({ kind: 'upload', ref: label.ref, file: 'image' });
    expect(viaLabel).toMatchObject({
      ok: true,
      step: { kind: 'upload', file: 'image', target: { name: 'Add photo' } },
    });
    expect(await other.locator('#files').textContent()).toMatch(/^photo:bugpatrol-sample\.png:\d+$/);
    elements = (await driver.observe()).elements;
    const input = elements.find((element) => element.name === 'Attach document')!;
    expect((await driver.act({ kind: 'upload', ref: input.ref, file: 'pdf' })).ok).toBe(true);
    expect(await other.locator('#files').textContent()).toMatch(/^doc:bugpatrol-sample\.pdf:\d+$/);
    const heading = (await driver.observe()).elements.find((element) => element.name === 'More')!;
    const refused = await driver.act({ kind: 'upload', ref: heading.ref, file: 'text' });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('No file picker opened') });
  }, 15_000);

  it('accepts a native confirm and reports it in the next observation', async () => {
    const remove = (await driver.observe()).elements.find((element) => element.name === 'Remove')!;
    expect((await driver.act({ kind: 'tap', ref: remove.ref })).ok).toBe(true);
    expect(await other.locator('#files').textContent()).toBe('removed');
    expect((await driver.observe()).dialogs).toEqual(['confirm "Remove it?": accepted']);
    expect((await driver.observe()).dialogs).toEqual([]);
  });

  it('dismisses a native confirm when the tap requests the cancel path', async () => {
    const remove = (await driver.observe()).elements.find((element) => element.name === 'Remove')!;
    const result = await driver.act({ kind: 'tap', ref: remove.ref, dialog: 'dismiss' });
    expect(result).toMatchObject({ ok: true, step: { kind: 'tap', dialog: 'dismiss' } });
    expect(await other.locator('#files').textContent()).toBe('kept');
    expect((await driver.observe()).dialogs).toEqual(['confirm "Remove it?": dismissed']);
  });

  it('dismisses a confirm the tap opens after a later wait has started', async () => {
    const later = (await driver.observe()).elements.find((element) => element.name === 'Remove later')!;
    expect((await driver.act({ kind: 'tap', ref: later.ref, dialog: 'dismiss' })).ok).toBe(true);
    expect((await driver.act({ kind: 'wait', ms: 1200 })).ok).toBe(true);
    await expect.poll(() => other.locator('#files').textContent()).toBe('spared');
  });

  it('changes the page viewport and records the replayable size', async () => {
    const result = await driver.act({ kind: 'viewport', width: 320, height: 240 });
    expect(result).toMatchObject({ ok: true, step: { kind: 'viewport', width: 320, height: 240 } });
    expect(await other.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({
      width: 320,
      height: 240,
    });
    expect((await driver.observe()).viewport).toMatchObject({ width: 320, height: 240 });
  });

  it('captures plain visible viewport text (including inline spans) and excludes hidden or scrolled-out text', async () => {
    const textPage = await context.newPage();
    try {
      await textPage.setContent(`
        <label for="runs-on">Runs on</label>
        <select id="runs-on"><option value="dev_1" selected>Barry</option></select>
        <p>A run starts on <strong>barry</strong>.</p>
        <div style="display:none">Hidden display text</div>
        <div style="visibility:hidden">Hidden visibility text</div>
        <div style="opacity:0">Transparent text</div>
        <div style="width:1px;height:1px;overflow:hidden">Screen reader only text</div>
        <div style="height:40px;overflow:auto">
          <div style="height:120px">Visible top line</div>
          <p>Scrolled below container</p>
        </div>
        <p>Token secret-value-123 here</p>
      `);
      const textDriver = new FixtureDriver({
        url: '',
        viewport: { width: 800, height: 600 },
        redact: (value) => value.replaceAll('secret-value-123', '[REDACTED]'),
      });
      textDriver.bind(browser, context, textPage);
      const observation = await textDriver.observe();
      expect(observation.visibleText).toContain('A run starts on barry.');
      expect(observation.visibleText).toContain('Barry');
      expect(observation.visibleText).toContain('Visible top line');
      expect(observation.visibleText).toContain('Token [REDACTED] here');
      expect(observation.visibleText).not.toContain('secret-value-123');
      expect(observation.visibleText).not.toContain('Hidden display text');
      expect(observation.visibleText).not.toContain('Hidden visibility text');
      expect(observation.visibleText).not.toContain('Transparent text');
      expect(observation.visibleText).not.toContain('Screen reader only text');
      expect(observation.visibleText).not.toContain('Scrolled below container');
    } finally {
      await textPage.close();
    }
  });

  it.each(['overflow container', 'viewport'] as const)(
    'excludes clipped lines from a partially visible text node (%s)',
    async (boundary) => {
      const clipPage = await context.newPage();
      try {
        const style = boundary === 'overflow container' ? 'height:20px;overflow:hidden' : 'position:absolute;top:580px';
        await clipPage.setContent(
          `<div style="white-space:pre;font:16px/20px monospace;${style}">Visible first line\nHidden second line</div>`,
        );
        const text = await observeVisibleText(clipPage);
        expect(text).toContain('Visible first line');
        expect(text).not.toContain('Hidden second line');
      } finally {
        await clipPage.close();
      }
    },
  );

  it('captures direct shadow-root text and assigned slot text without invisible slot fallback', async () => {
    const shadowPage = await context.newPage();
    try {
      await shadowPage.setContent(
        '<div id="direct"></div><div id="slotted"><p>A run starts on barry.</p></div><div id="fallback"></div>',
      );
      await shadowPage.evaluate(() => {
        document.querySelector('#direct')!.attachShadow({ mode: 'open' }).textContent = 'Direct shadow copy';
        document.querySelector('#slotted')!.attachShadow({ mode: 'open' }).innerHTML =
          '<slot><span>No runner selected</span></slot>';
        document.querySelector('#fallback')!.attachShadow({ mode: 'open' }).innerHTML =
          '<slot><span>Default fallback copy</span></slot>';
      });
      const text = await observeVisibleText(shadowPage);
      expect(text).toContain('Direct shadow copy');
      expect(text).toContain('A run starts on barry.');
      expect(text).not.toContain('No runner selected');
      expect(text).toContain('Default fallback copy');
    } finally {
      await shadowPage.close();
    }
  });

  it.each(['<slot style="visibility:hidden"></slot>', '<div style="visibility:hidden"><slot></slot></div>'])(
    'excludes assigned plain text hidden by %s while preserving explicit visibility overrides',
    async (shadowHtml) => {
      const slotPage = await context.newPage();
      try {
        await slotPage.setContent(
          '<div id="host">Hidden assigned sentence<span style="visibility:visible">Explicit visible</span></div><p>Visible sibling sentence</p>',
        );
        await slotPage.evaluate((html) => {
          document.querySelector('#host')!.attachShadow({ mode: 'open' }).innerHTML = html;
        }, shadowHtml);
        const text = await observeVisibleText(slotPage);
        expect(text).toContain('Visible sibling sentence');
        expect(text).toContain('Explicit visible');
        expect(text).not.toContain('Hidden assigned sentence');
      } finally {
        await slotPage.close();
      }
    },
  );
});

describe('openAllowed', () => {
  const web = new URL('http://localhost:3000/app');
  const packaged = new URL('file:///opt/app/resources/index.html');
  it.each([
    ['http://localhost:3000/settings', web, [], true],
    ['https://localhost:3000/', web, [], false],
    ['https://accounts.example.com/login', web, [], false],
    ['https://accounts.example.com/login', web, ['https://accounts.example.com'], true],
    ['https://accounts.example.com/login', web, ['not a url'], false],
    ['file:///etc/passwd', web, [], false],
    ['javascript:alert(1)', web, [], false],
    ['data:text/html,hi', web, [], false],
    ['file:///opt/app/resources/settings.html', packaged, [], true],
    ['file:///etc/passwd', packaged, [], false],
  ] as const)('%s from %s with %j: %s', (url, home, allowed, expected) => {
    expect(openAllowed(new URL(url), home, [...allowed])).toBe(expected);
  });
});
