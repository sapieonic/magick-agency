import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:magick_agency_agent/app/theme/app_theme.dart';
import 'package:magick_agency_agent/app/theme/tokens.dart';

/// Error words are text: they take [AppTokens.danger], the danger TEXT colour, never Material's
/// `colorScheme.error`, which is the danger FILL ([AppTokens.dangerDeep]; Newsprint's dark one is
/// 3.5:1 on a sheet). Every palette, both themes.
void main() {
  double ratio(Color a, Color b) {
    final (la, lb) = (a.computeLuminance(), b.computeLuminance());
    return ((la > lb ? la : lb) + 0.05) / ((la > lb ? lb : la) + 0.05);
  }

  Color? colourOf(WidgetTester tester, String text) =>
      tester.widgetList<RichText>(find.byType(RichText)).firstWhere((w) => w.text.toPlainText() == text).text.style?.color;

  for (final palette in palettes.values) {
    for (final brightness in Brightness.values) {
      final t = palette.tokens(brightness);
      final where = '${palette.id}, ${brightness.name}';

      testWidgets('$where: a field\'s error text and its over-limit counter are danger, not the fill', (tester) async {
        await tester.pumpWidget(
          MaterialApp(
            theme: buildTheme(palette, brightness),
            home: Scaffold(
              backgroundColor: t.bgSecondary,
              body: Column(
                children: [
                  const TextField(decoration: InputDecoration(labelText: 'Amount', errorText: 'Write an amount.')),
                  TextField(controller: TextEditingController(text: 'abcdef'), maxLength: 3),
                ],
              ),
            ),
          ),
        );
        expect(colourOf(tester, 'Write an amount.'), t.danger);
        expect(colourOf(tester, '6/3'), t.danger, reason: 'the counter past maxLength');
        // The field sits on a sheet or a card: the error reads there.
        expect(ratio(t.danger, t.bgSecondary), greaterThanOrEqualTo(4.5));
      });
    }
  }

  for (final brightness in Brightness.values) {
    testWidgets('the time picker\'s "Enter a valid time" is danger under errorTextAsDanger (${brightness.name})', (tester) async {
      final t = activePalette.tokens(brightness);
      await tester.pumpWidget(
        MaterialApp(
          theme: buildTheme(activePalette, brightness),
          home: Builder(
            builder: (context) => TextButton(
              onPressed: () => showTimePicker(
                context: context,
                initialTime: const TimeOfDay(hour: 10, minute: 0),
                initialEntryMode: TimePickerEntryMode.input,
                builder: errorTextAsDanger,
              ),
              child: const Text('open'),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextFormField).first, '99');
      await tester.tap(find.text('OK'));
      await tester.pumpAndSettle();
      expect(colourOf(tester, 'Enter a valid time'), t.danger);
    });
  }
}
