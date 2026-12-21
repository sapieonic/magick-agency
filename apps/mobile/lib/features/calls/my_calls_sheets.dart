import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../app/theme/tokens.dart';
import '../../core/station/station_view.dart';
import '../missed/missed_on_duty.dart';
import 'calls_screen.dart';
import 'my_calls_controller.dart';
import 'my_calls_copy.dart';

/// My calls where the tab cannot go: over the station.
///
/// On duty on a campaign the station holds the agent (M4): leaving it would
/// close the station and lose their place in the queue. The console opens My
/// calls in a new browser tab for the same reason (`agencyStationExit.ts`,
/// CL65). The app's equivalent is a sheet over the station, as the Missed list
/// already was (IQ48): the router's rules are untouched, the station stays
/// underneath with nothing paused or changed, and the sheet closes itself when
/// another call reaches the agent ([CloseWhenAnotherCall]).
///
/// * [showMyCallsOnDuty]: the whole of My calls, from the My calls tab while
///   held on the station.
/// * [showCustomerCalls]: one customer's calls (CL64), from See calls on a row
///   of My customers, with their details and, where the campaign allows,
///   their recordings.

/// Opens My calls over the station. A provider, so the shell's tests see the
/// tab open it without building the list.
final myCallsOnDutyOpenerProvider = Provider<void Function(BuildContext context)>(
  (ref) => (context) => unawaited(showMyCallsOnDuty(context)),
);

/// Opens one customer's calls. A provider, so My customers' tests see See calls
/// open it without building the list.
final customerCallsOpenerProvider = Provider<void Function(BuildContext context, MyCallsCustomer customer)>(
  (ref) => (context, customer) => unawaited(showCustomerCalls(context, customer)),
);

/// The whole of My calls in a sheet over the station: closed by Close, the
/// back gesture, a Call back (which moves to the soft phone's pad) or another
/// call reaching the agent. Its Missed calls list opens the Missed list's own
/// sheet in its place.
Future<void> showMyCallsOnDuty(BuildContext context) => _showListSheet(
      context,
      key: const Key('my-calls-on-duty-sheet'),
      title: (_) => MyCallsCopy.title,
      provider: myCallsControllerProvider,
    );

/// One customer's calls in a sheet ("Calls with Asha Rao"), over My customers.
/// Titled by the server's name for them once the first page lands, by
/// [MyCallsCustomer.label] until then.
Future<void> showCustomerCalls(BuildContext context, MyCallsCustomer customer) {
  final provider = customerCallsControllerProvider(customer);
  return _showListSheet(
    context,
    key: const Key('customer-calls-sheet'),
    title: (ref) {
      final contact = ref.watch(provider.select((s) => s.contact));
      return MyCallsCopy.callsWith(contact == null ? customer.label : MyCallsCopy.contactLabel(contact));
    },
    provider: provider,
    forCustomer: true,
  );
}

Future<void> _showListSheet(
  BuildContext context, {
  required Key key,
  required String Function(WidgetRef ref) title,
  required NotifierProvider<MyCallsController, MyCallsState> provider,
  bool forCustomer = false,
}) {
  final container = ProviderScope.containerOf(context, listen: false);
  final station = container.read(stationViewProvider);
  // Under the sheet: where the Missed list's own sheet opens from.
  final below = context;
  Widget sheet(BuildContext sheet) {
    // Now, by this sheet's own route: `maybePop` would wait a frame, and a sheet pushed meanwhile
    // (the Missed list's) would make it drop the pop and leave this one under it.
    void close() {
      final route = ModalRoute.of(sheet);
      if (route == null || !route.isActive) return;
      final navigator = Navigator.of(sheet);
      route.isCurrent ? navigator.pop() : navigator.removeRoute(route);
    }

    final body = FractionallySizedBox(
      heightFactor: 0.94,
      child: Column(
        key: key,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(Space.lg, Space.sm, Space.xs, Space.xs),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Consumer(
                        builder: (context, ref, _) => Semantics(
                          header: true,
                          child: Text(
                            title(ref),
                            key: const Key('calls-sheet-title'),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: Theme.of(context).textTheme.titleLarge,
                          ),
                        ),
                      ),
                      MyCallsCountLine(provider: provider),
                    ],
                  ),
                ),
                TextButton(
                  key: const Key('calls-sheet-close'),
                  onPressed: close,
                  child: const Text(MyCallsCopy.close),
                ),
              ],
            ),
          ),
          Expanded(
            child: MyCallsView(
              provider: provider,
              forCustomer: forCustomer,
              onLeave: close,
              // Over the station, the Missed list is its own sheet (IQ48): this one gives way to it.
              onOpenMissedList: station == null
                  ? null
                  : () {
                      close();
                      if (below.mounted) container.read(missedOnDutyOpenerProvider)(below);
                    },
            ),
          ),
        ],
      ),
    );
    // A call takes the screen: on a station, the sheet closes for the next one. Off duty there is
    // no station call to give way to.
    return station == null ? body : CloseWhenAnotherCall(callId: station.callId, child: body);
  }

  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    // Over the tab bar too, from the station's body or the tab bar alike.
    useRootNavigator: true,
    builder: sheet,
  );
}
