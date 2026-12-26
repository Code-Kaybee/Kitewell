//! A contract account that verifies a passkey signature, driving the registry
//! through real authorization entries (no `mock_all_auths`).

use kitewell::{Kitewell, KitewellClient};
use p256::ecdsa::{signature::hazmat::PrehashSigner, Signature, SigningKey};
use passkey_account::{PasskeyAccount, PasskeySignature};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    xdr::{
        HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs, Limits, ScVal,
        SorobanAddressCredentials, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
        SorobanAuthorizedInvocation, SorobanCredentials, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, String, TryFromVal, Val, Vec,
};

extern crate std;

const EXPIRES: u32 = 1_000;

struct Passkey(SigningKey);

impl Passkey {
    fn new(seed: u8) -> Self {
        Passkey(SigningKey::from_slice(&[seed; 32]).unwrap())
    }

    fn public_key(&self, env: &Env) -> BytesN<65> {
        let point = self.0.verifying_key().to_encoded_point(false);
        BytesN::from_array(env, point.as_bytes().try_into().unwrap())
    }

    /// What a browser and authenticator produce for `navigator.credentials.get`.
    fn assert(&self, env: &Env, challenge: &[u8; 32]) -> PasskeySignature {
        let mut authenticator_data = [0u8; 37];
        authenticator_data[32] = 0x05; // user present and verified
        let json = std::format!(
            "{{\"type\":\"webauthn.get\",\"challenge\":\"{}\",\"origin\":\"https://lab.example\"}}",
            base64url(challenge)
        );
        let client_data_json = Bytes::from_slice(env, json.as_bytes());

        let mut message = Bytes::from_array(env, &authenticator_data);
        message.extend_from_array(&env.crypto().sha256(&client_data_json).to_array());
        let digest = env.crypto().sha256(&message).to_array();
        let signature: Signature = self.0.sign_prehash(&digest).unwrap();
        let signature = signature.normalize_s().unwrap_or(signature);

        PasskeySignature {
            authenticator_data: Bytes::from_array(env, &authenticator_data),
            client_data_json,
            signature: BytesN::from_array(env, &signature.to_bytes().into()),
        }
    }
}

fn base64url(bytes: &[u8]) -> std::string::String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = std::string::String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..=chunk.len() {
            out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

struct Lab {
    env: Env,
    registry: Address,
    account: Address,
    passkey: Passkey,
}

fn lab() -> Lab {
    let env = Env::default();
    env.ledger().set_sequence_number(100);
    let passkey = Passkey::new(7);
    let account = env.register(PasskeyAccount, (passkey.public_key(&env),));
    let admin = Address::generate(&env);
    env.mock_all_auths();
    let registry = env.register(Kitewell, (admin,));
    env.set_auths(&[]);
    Lab {
        env,
        registry,
        account,
        passkey,
    }
}

impl Lab {
    fn client(&self) -> KitewellClient<'_> {
        KitewellClient::new(&self.env, &self.registry)
    }

    /// An authorization entry for `function(args)` signed by `signer`.
    fn entry(
        &self,
        signer: &Passkey,
        nonce: i64,
        function: &str,
        args: Vec<Val>,
    ) -> SorobanAuthorizationEntry {
        let env = &self.env;
        let args: std::vec::Vec<ScVal> = args
            .iter()
            .map(|v| ScVal::try_from_val(env, &v).unwrap())
            .collect();
        let invocation = SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: self.registry.clone().into(),
                function_name: function.try_into().unwrap(),
                args: args.try_into().unwrap(),
            }),
            sub_invocations: VecM::default(),
        };
        let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
            network_id: env.ledger().network_id().to_array().into(),
            nonce,
            signature_expiration_ledger: EXPIRES,
            invocation: invocation.clone(),
        });
        let xdr = preimage.to_xdr(Limits::none()).unwrap();
        let payload = env
            .crypto()
            .sha256(&Bytes::from_slice(env, &xdr))
            .to_array();
        let signature: Val = signer.assert(env, &payload).into_val(env);

        SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: self.account.clone().into(),
                nonce,
                signature_expiration_ledger: EXPIRES,
                signature: ScVal::try_from_val(env, &signature).unwrap(),
            }),
            root_invocation: invocation,
        }
    }

    fn register_args(&self, name: &str) -> Vec<Val> {
        (self.account.clone(), String::from_str(&self.env, name)).into_val(&self.env)
    }
}

#[test]
fn a_passkey_account_registers_renames_and_unregisters() {
    let lab = lab();
    let env = &lab.env;
    let client = lab.client();
    let ada = String::from_str(env, "ada");
    let grace = String::from_str(env, "grace");

    let entry = lab.entry(&lab.passkey, 1, "register", lab.register_args("ada"));
    client.set_auths(&[entry]).register(&lab.account, &ada);
    assert_eq!(client.get_builder(&lab.account), Some(ada));
    assert_eq!(client.builder_count(), 1);

    let entry = lab.entry(&lab.passkey, 2, "rename", lab.register_args("grace"));
    client.set_auths(&[entry]).rename(&lab.account, &grace);
    assert_eq!(client.get_builder(&lab.account), Some(grace));

    let entry = lab.entry(
        &lab.passkey,
        3,
        "unregister",
        (lab.account.clone(),).into_val(env),
    );
    client.set_auths(&[entry]).unregister(&lab.account);
    assert_eq!(client.get_builder(&lab.account), None);
    assert_eq!(client.builder_count(), 0);
}

#[test]
fn a_signature_by_another_key_is_refused() {
    let lab = lab();
    let entry = lab.entry(&Passkey::new(9), 1, "register", lab.register_args("ada"));
    let result = lab
        .client()
        .set_auths(&[entry])
        .try_register(&lab.account, &String::from_str(&lab.env, "ada"));
    assert!(result.is_err());
    assert_eq!(lab.client().builder_count(), 0);
}

#[test]
fn a_replayed_entry_is_refused() {
    let lab = lab();
    let client = lab.client();
    let ada = String::from_str(&lab.env, "ada");
    let register = lab.entry(&lab.passkey, 1, "register", lab.register_args("ada"));
    client
        .set_auths(core::slice::from_ref(&register))
        .register(&lab.account, &ada);
    let remove = lab.entry(
        &lab.passkey,
        2,
        "unregister",
        (lab.account.clone(),).into_val(&lab.env),
    );
    client.set_auths(&[remove]).unregister(&lab.account);

    // The registry would accept the name again; the spent nonce does not.
    assert!(client
        .set_auths(&[register])
        .try_register(&lab.account, &ada)
        .is_err());
    assert_eq!(client.builder_count(), 0);
}

#[test]
fn a_signature_over_another_payload_is_refused() {
    let lab = lab();
    let mut entry = lab.entry(&lab.passkey, 1, "register", lab.register_args("ada"));
    // Same signature, different nonce: the payload no longer matches the challenge.
    let SorobanCredentials::Address(credentials) = &mut entry.credentials else {
        unreachable!()
    };
    credentials.nonce = 2;
    let result = lab
        .client()
        .set_auths(&[entry])
        .try_register(&lab.account, &String::from_str(&lab.env, "ada"));
    assert!(result.is_err());
}
