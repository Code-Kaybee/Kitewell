//! A minimal passkey account, for tests and the Testnet Lab only.
//!
//! `__check_auth` accepts one WebAuthn assertion by the key given to the
//! constructor. It has no recovery, no spending policy, does not look at what is
//! being authorised and does not check the relying party. Do not use it to hold
//! anything of value.
#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, Bytes, BytesN, Env, Symbol, Vec,
};

const KEY: Symbol = symbol_short!("key");

/// Longest `clientDataJSON` accepted.
const MAX_CLIENT_DATA: usize = 1024;
/// `rpIdHash` (32), flags (1) and signature counter (4).
const MIN_AUTHENTICATOR_DATA: u32 = 37;
const USER_PRESENT: u8 = 0x01;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    ClientDataTooLong = 1,
    NotAnAssertion = 2,
    ChallengeMismatch = 3,
    UserNotPresent = 4,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct PasskeySignature {
    pub authenticator_data: Bytes,
    pub client_data_json: Bytes,
    /// `r || s`, with `s` in the lower half of the curve order.
    pub signature: BytesN<64>,
}

/// Unpadded base64url of 32 bytes: always 43 characters.
fn base64url(bytes: &[u8; 32]) -> [u8; 43] {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = [0u8; 43];
    let mut buffer: u32 = 0;
    let mut bits = 0;
    let mut at = 0;
    for byte in bytes {
        buffer = (buffer << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 6 {
            bits -= 6;
            out[at] = ALPHABET[((buffer >> bits) & 63) as usize];
            at += 1;
        }
    }
    out[at] = ALPHABET[((buffer << (6 - bits)) & 63) as usize];
    out
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

/// The assertion must be a `webauthn.get` whose challenge is exactly the
/// payload the host asks this account to authorise.
fn check_client_data(data: &Bytes, payload: &[u8; 32]) -> Result<(), Error> {
    let length = data.len() as usize;
    if length > MAX_CLIENT_DATA {
        return Err(Error::ClientDataTooLong);
    }
    let mut buffer = [0u8; MAX_CLIENT_DATA];
    data.copy_into_slice(&mut buffer[..length]);
    let json = &buffer[..length];

    if !contains(json, b"\"type\":\"webauthn.get\"") {
        return Err(Error::NotAnAssertion);
    }
    const PREFIX: &[u8] = b"\"challenge\":\"";
    let mut needle = [0u8; PREFIX.len() + 43 + 1];
    needle[..PREFIX.len()].copy_from_slice(PREFIX);
    needle[PREFIX.len()..PREFIX.len() + 43].copy_from_slice(&base64url(payload));
    needle[PREFIX.len() + 43] = b'"';
    if !contains(json, &needle) {
        return Err(Error::ChallengeMismatch);
    }
    Ok(())
}

#[contract]
pub struct PasskeyAccount;

#[contractimpl]
impl PasskeyAccount {
    /// `public_key` is the uncompressed secp256r1 point (`0x04 || x || y`).
    pub fn __constructor(env: Env, public_key: BytesN<65>) {
        env.storage().instance().set(&KEY, &public_key);
    }

    pub fn public_key(env: Env) -> BytesN<65> {
        env.storage().instance().get(&KEY).unwrap()
    }
}

#[contractimpl]
impl CustomAccountInterface for PasskeyAccount {
    type Signature = PasskeySignature;
    type Error = Error;

    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: PasskeySignature,
        _auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        check_client_data(&signature.client_data_json, &signature_payload.to_array())?;

        let data = &signature.authenticator_data;
        if data.len() < MIN_AUTHENTICATOR_DATA || data.get(32).unwrap_or(0) & USER_PRESENT == 0 {
            return Err(Error::UserNotPresent);
        }

        // WebAuthn signs authenticatorData || SHA-256(clientDataJSON).
        let mut message = data.clone();
        message.extend_from_array(&env.crypto().sha256(&signature.client_data_json).to_array());

        // Traps when the signature is not by the stored key.
        env.crypto().secp256r1_verify(
            &Self::public_key(env.clone()),
            &env.crypto().sha256(&message),
            &signature.signature,
        );
        Ok(())
    }
}
