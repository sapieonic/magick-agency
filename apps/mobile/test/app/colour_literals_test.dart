import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// The app carries no colours of its own (B29, `docs/theming.md` §7): every colour is a palette's,
/// read through `context.tokens` / `context.stateTokens`. A literal reads in one theme and one
/// palette only. The theme itself (`lib/app/theme/**`, where the generated palettes live) is the
/// one place a colour is written; anywhere else a literal fails here, unless [allowed] names it.
///
/// Like the web's guard (`apps/console/src/__tests__/colourLiterals.test.ts`), with Dart's forms:
/// `Color(…)`, `Color.from…(…)`, Material's swatches and `Colors.<name>` (only
/// `Colors.transparent`, which is no colour), and Cupertino's.

/// A literal kept on purpose: the file (under `lib/`), the exact text, and why.
const allowed = [
  ('features/auth/auth_widgets.dart', 'Color(0xFF4285F4)', 'the Google "G" is Google\'s own blue in every palette'),
];

final _patterns = [
  RegExp(r'\bColor\s*\('),
  RegExp(r'\bColor\.from(ARGB|RGBO)?\s*\('),
  RegExp(r'\b(MaterialColor|MaterialAccentColor|ColorSwatch)\s*\('),
  RegExp(r'\bColors\.(?!transparent\b)[A-Za-z_]\w*'),
  RegExp(r'\bCupertinoColors\.\w+'),
];

/// Every colour literal on one line of Dart: string literals and `//` comments are dropped first,
/// so a word in a message or a doc comment is not a colour.
List<String> colourLiterals(String line) {
  final code = line
      .replaceAll(RegExp(r"'(?:[^'\\]|\\.)*'"), "''")
      .replaceAll(RegExp(r'"(?:[^"\\]|\\.)*"'), '""')
      .replaceFirst(RegExp(r'//.*$'), '');
  final hits = <String>[];
  for (final p in _patterns) {
    for (final m in p.allMatches(code)) {
      // The whole call for a constructor, so the allow-list names the value, not just `Color(`.
      final end = m.group(0)!.endsWith('(') ? code.indexOf(')', m.end) : -1;
      hits.add(end == -1 ? m.group(0)! : code.substring(m.start, end + 1));
    }
  }
  return hits;
}

void main() {
  group('the matcher', () {
    test('finds every way to write a colour', () {
      expect(colourLiterals('color: Color(0xFF4285F4),'), ['Color(0xFF4285F4)']);
      expect(colourLiterals('const c = Color (0x80000000);'), ['Color (0x80000000)']);
      expect(colourLiterals('Color.fromARGB(255, 1, 2, 3)'), ['Color.fromARGB(255, 1, 2, 3)']);
      expect(colourLiterals('Color.fromRGBO(1, 2, 3, 1)'), ['Color.fromRGBO(1, 2, 3, 1)']);
      expect(colourLiterals('Color.from(alpha: 1, red: 0, green: 0, blue: 0)'), hasLength(1));
      expect(colourLiterals('backgroundColor: Colors.white,'), ['Colors.white']);
      expect(colourLiterals('Colors.red.shade700'), ['Colors.red']);
      expect(colourLiterals('Colors.black12'), ['Colors.black12']);
      expect(colourLiterals('CupertinoColors.systemBlue'), ['CupertinoColors.systemBlue']);
      expect(colourLiterals('MaterialColor(0xFF000000, {})'), hasLength(1));
      expect(colourLiterals("Text('x', style: TextStyle(color: Colors.amber)) // done"), ['Colors.amber']);
    });

    test('lets tokens, blends, Colors.transparent, words and comments through', () {
      for (final line in [
        'color: t.accent,',
        'Color.alphaBlend(t.liveSubtle, t.bgPrimary)',
        'Color.lerp(a, b, t)!',
        'final Color colour;',
        'Color? borderColor,',
        'dividerColor: Colors.transparent,',
        '/// Writes Color(0xFF000000) in a doc comment.',
        'foo(); // Colors.white was here',
        "Text('Colors.red and Color(0x1) are words here')",
        'const List<Color> chart = [];',
        'ColorScheme(brightness: b)',
        'final scheme = Theme.of(context).colorScheme;',
      ]) {
        expect(colourLiterals(line), isEmpty, reason: line);
      }
    });
  });

  test('lib/ writes no colour outside the theme, but for the allow-list', () {
    final lib = Directory('lib');
    final files = lib
        .listSync(recursive: true)
        .whereType<File>()
        .where((f) => f.path.endsWith('.dart') && !f.path.endsWith('.g.dart'))
        .where((f) => !f.path.replaceAll(r'\', '/').contains('lib/app/theme/'))
        .toList();
    expect(files.length, greaterThan(100), reason: 'the scan must see the app');
    final found = <String>[];
    final used = <int>{};
    for (final f in files) {
      final rel = f.path.replaceAll(r'\', '/').split('lib/').skip(1).join('lib/');
      final lines = f.readAsLinesSync();
      for (var i = 0; i < lines.length; i++) {
        for (final hit in colourLiterals(lines[i])) {
          final k = allowed.indexWhere((a) => a.$1 == rel && a.$2 == hit);
          if (k >= 0) {
            used.add(k);
          } else {
            found.add('lib/$rel:${i + 1}: $hit');
          }
        }
      }
    }
    expect(found, isEmpty, reason: 'use a token (context.tokens, context.stateTokens), or allow it with a reason');
    for (var k = 0; k < allowed.length; k++) {
      expect(used, contains(k), reason: 'stale allow-list entry: ${allowed[k].$1} ${allowed[k].$2}');
    }
  });
}
