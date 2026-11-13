// The page reads completely without this file. It only adds the Copy buttons, which stay hidden
// until a browser that can run them is known to be present.
(function () {
  'use strict';

  function selectText(node) {
    var selection = window.getSelection();
    if (!selection) return;
    var range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function flash(button, label) {
    var original = button.getAttribute('data-label') || button.textContent;
    button.setAttribute('data-label', original);
    button.textContent = label;
    window.setTimeout(function () {
      button.textContent = original;
    }, 1600);
  }

  // A shell block copies only its commands: each line that starts with a "$ " prompt, without the
  // prompt, plus the lines a trailing backslash continues it onto. Every other block copies exactly
  // as shown.
  function textOf(target) {
    var text = target.textContent;
    if (!/^\$ /m.test(text)) return text;
    var kept = [];
    var continuing = false;
    text.split('\n').forEach(function (line) {
      if (line.indexOf('$ ') === 0) {
        kept.push(line.slice(2));
      } else if (continuing) {
        kept.push(line);
      } else {
        return;
      }
      continuing = /\\$/.test(line);
    });
    return kept.join('\n');
  }

  function copyFrom(button) {
    var target = document.getElementById(button.getAttribute('data-copy'));
    if (!target) return;
    var text = textOf(target);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () {
          flash(button, 'Copied');
        },
        function () {
          selectText(target);
          flash(button, 'Selected');
        },
      );
    } else {
      selectText(target);
      flash(button, 'Selected');
    }
  }

  Array.prototype.forEach.call(document.querySelectorAll('button[data-copy]'), function (button) {
    button.hidden = false;
    button.addEventListener('click', function () {
      copyFrom(button);
    });
  });
})();
