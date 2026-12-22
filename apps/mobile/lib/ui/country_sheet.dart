import 'package:agency_wire/agency_wire.dart';
import 'package:flutter/material.dart';

import '../app/theme/tokens.dart';

/// A bottom sheet to pick a country, each beside its calling code; null when it is closed without
/// one. [keyFor] names a row for the tests.
Future<SearchCountry?> showCountrySheet(
  BuildContext context, {
  required String title,
  required List<SearchCountry> countries,
  required SearchCountry selected,
  required String Function(SearchCountry) keyFor,
}) =>
    showModalBottomSheet<SearchCountry>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(Space.lg, 0, Space.lg, Space.sm),
              child: Text(title, style: Theme.of(context).textTheme.titleMedium),
            ),
            for (final c in countries)
              ListTile(
                key: Key(keyFor(c)),
                title: Text(c.name),
                // A country the picker does not list is named by its code already.
                trailing: c.unlisted ? null : Text('+${c.callingCode}'),
                selected: c == selected,
                onTap: () => Navigator.of(context).pop(c),
              ),
          ],
        ),
      ),
    );
