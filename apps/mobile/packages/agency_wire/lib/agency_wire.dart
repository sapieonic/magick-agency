/// Wire types for the Magick Agency agent app: the station socket, the
/// session and action routes, the soft phone, the agent's own reads, My calls, customer
/// history (with its search-box number rule), the platform shapes (with the
/// sign-in number's rule), and Mode B's
/// push devices and ring routes, floor assist (Need help, a supervisor's
/// messages), and the agent station redesign's additions (tile icons, the
/// number display, the call-later tag, typed facts, the script, My day), and
/// the card's rules as the domain has them (AS19: the name guess, the hero
/// rule, the phone rule, the chosen tiles, the parse rule).
///
/// Hand-written against `packages/contracts/src`; every type names the
/// TypeScript type it mirrors. Drift guards: `packages/contracts/fixtures/agent/`.
library;

export 'src/actions.dart';
export 'src/agent_station.dart';
export 'src/assignment.dart';
export 'src/context_facts.dart';
export 'src/customer_history.dart';
export 'src/customer_search_number.dart';
export 'src/enums.dart' hide wireIndex;
export 'src/errors.dart';
export 'src/fact_rules.dart';
export 'src/floor_assist.dart';
export 'src/inbound.dart';
export 'src/json.dart' show WireFormatException;
export 'src/my_calls.dart';
export 'src/platform.dart';
export 'src/push_devices.dart';
export 'src/reads.dart';
export 'src/session.dart';
export 'src/sign_in_number.dart';
export 'src/softphone.dart';
export 'src/station.dart';
