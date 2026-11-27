/// Tanzania mobile prefix -> AzamPay MNO provider name.
///
/// Prefixes follow the TCRA national numbering plan: Vodacom 72/74/75/76/79,
/// Honora (Tigo, now Yas) 65/67/70/71/77, Airtel 66/68/69/78,
/// Halotel 61/62/63. (066 is Airtel by the owner's decision; sources
/// disagree on it, see the server file.)
///
/// Deliberately not mapped, so the user's own selection is sent:
/// 073 (TTCL / T-Pesa, which AzamPay does not support), 060 (reserved)
/// and 064 (not operational).
///
/// Keep in sync with `functions/payment_helpers.js`, which makes the final
/// decision on the server and records the sources.
const Map<String, String> azamPayProviderByPrefix = {
  '072': 'Mpesa',
  '074': 'Mpesa',
  '075': 'Mpesa',
  '076': 'Mpesa',
  '079': 'Mpesa',
  '065': 'Tigo',
  '067': 'Tigo',
  '070': 'Tigo',
  '071': 'Tigo',
  '077': 'Tigo',
  '066': 'Airtel',
  '068': 'Airtel',
  '069': 'Airtel',
  '078': 'Airtel',
  '061': 'Halopesa',
  '062': 'Halopesa',
  '063': 'Halopesa',
};

/// The provider for [rawPhone]'s prefix, or null when the prefix is unknown.
///
/// The prefix is the network a number was first issued on, so it can be
/// wrong for a number that was ported to another network.
String? azamPayProviderForPhone(String rawPhone) {
  final d = normalizeAzamPayPhone(rawPhone);
  if (d.length < 3) return null;
  return azamPayProviderByPrefix[d.substring(0, 3)];
}

/// Azampesa is a wallet any number can hold, so it cannot be inferred from a
/// prefix and must never be replaced by a detected network.
const String azampesaProvider = 'Azampesa';

bool isAzampesaChoice(String? provider) =>
    (provider ?? '').trim().toLowerCase() == 'azampesa';

/// Which provider to send for [rawPhone] given what the user [selected].
///
/// An explicit Azampesa choice is kept. Otherwise the phone prefix wins, and
/// [selected] is used only when the prefix is unknown.
String resolveAzamPayProvider(String rawPhone, String selected) {
  if (isAzampesaChoice(selected)) return azampesaProvider;
  return azamPayProviderForPhone(rawPhone) ?? selected;
}

String normalizeAzamPayPhone(String raw) {
  var d = raw.replaceAll(RegExp(r'\D'), '');
  if (d.startsWith('255') && d.length >= 12) {
    d = '0${d.substring(3)}';
  } else if (d.length == 9 && (d.startsWith('6') || d.startsWith('7'))) {
    d = '0$d';
  }
  return d;
}

bool isValidAzamPayPhone(String raw) =>
    RegExp(r'^0[0-9]{9}$').hasMatch(normalizeAzamPayPhone(raw));
