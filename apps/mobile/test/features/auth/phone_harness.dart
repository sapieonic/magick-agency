import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:magick_agency_agent/app/router.dart';
import 'package:magick_agency_agent/app/routes.dart';
import 'package:magick_agency_agent/app/theme/app_theme.dart';
import 'package:magick_agency_agent/app/theme/tokens.dart';
import 'package:magick_agency_agent/core/auth/app_gate.dart';
import 'package:magick_agency_agent/features/auth/invite_pending_screen.dart';
import 'package:magick_agency_agent/features/auth/no_membership_screen.dart';
import 'package:magick_agency_agent/features/auth/phone_sign_in_screen.dart';
import 'package:magick_agency_agent/features/auth/phone_wait_screens.dart';
import 'package:magick_agency_agent/features/auth/sign_in_screen.dart';
import 'package:magick_agency_agent/features/join/invite_screen.dart';

import '../../core/auth/support/harness.dart';

/// Signing in with a mobile number over the app's own redirect: the real getting-in screens, and a
/// stand-in for everything after them.
final _phoneRouterProvider = Provider.family<GoRouter, String>((ref, location) {
  Widget at(GoRouterState s) => Scaffold(body: Text('at ${s.uri}'));
  return buildAppRouter(ref, initialLocation: location, routes: [
    GoRoute(path: Routes.splash, builder: (_, s) => at(s)),
    GoRoute(
      path: Routes.signIn,
      builder: (_, _) => const SignInScreen(),
      routes: [GoRoute(path: 'mobile', builder: (_, _) => const PhoneSignInScreen())],
    ),
    GoRoute(path: Routes.noMembership, builder: (_, _) => const NoMembershipScreen()),
    GoRoute(path: Routes.invitePending, builder: (_, _) => const InvitePendingScreen()),
    GoRoute(path: Routes.inviteExpired, builder: (_, _) => const InviteExpiredScreen()),
    GoRoute(path: Routes.accessPaused, builder: (_, _) => const AccessPausedScreen()),
    GoRoute(path: Routes.invitePattern, builder: (_, s) => InviteScreen(token: s.pathParameters['token']!)),
    GoRoute(path: Routes.home, builder: (_, s) => at(s)),
  ]);
});

/// The app's own fonts, so that lines break where they do on a phone.
Future<void> loadAppFonts() async {
  for (final (family, files) in [
    ('Inter', ['Inter-400', 'Inter-500', 'Inter-600']),
    ('PlusJakartaSans', ['PlusJakartaSans-600', 'PlusJakartaSans-700', 'PlusJakartaSans-800']),
  ]) {
    final loader = FontLoader(family);
    for (final f in files) {
      loader.addFont(Future.value(ByteData.sublistView(File('assets/fonts/$f.ttf').readAsBytesSync())));
    }
    await loader.load();
  }
}

/// Opens [location] on a small phone at [textScale].
Future<ProviderContainer> openPhoneApp(
  WidgetTester tester,
  Harness h, {
  String location = Routes.phoneSignIn,
  double textScale = 1,
  Size size = const Size(360, 640),
  Brightness brightness = Brightness.light,
  List<Override> extra = const [],
}) async {
  tester.view.devicePixelRatio = 2;
  tester.view.physicalSize = size * 2;
  addTearDown(tester.view.reset);
  final c = ProviderContainer.test(overrides: [...h.overrides, ...extra]);
  c.listen(appGateProvider, (_, _) {});
  await tester.pumpWidget(UncontrolledProviderScope(
    container: c,
    child: MaterialApp.router(
      debugShowCheckedModeBanner: false,
      theme: buildTheme(activePalette, brightness),
      routerConfig: c.read(_phoneRouterProvider(location)),
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(textScale)),
        child: child!,
      ),
    ),
  ));
  await tester.pumpAndSettle();
  return c;
}

/// [ravisNumber] in a sentence: its spaces do not break.
const shownNumber = '+91\u00A098765\u00A044821';

final numberField = find.byKey(const Key('phone-number'));
final codeField = find.byKey(const Key('phone-code'));

String textIn(WidgetTester tester, Finder field) => tester.widget<TextField>(field).controller!.text;

bool focused(WidgetTester tester, Finder field) => tester.widget<TextField>(field).focusNode!.hasFocus;

/// Types [number] and asks for a code.
Future<void> askForCode(WidgetTester tester, [String number = '98765 44821']) async {
  await tester.enterText(numberField, number);
  await tester.pumpAndSettle();
  await tapVisible(tester, find.text('Send code'));
  await tester.pumpAndSettle();
}
