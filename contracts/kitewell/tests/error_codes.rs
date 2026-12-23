use kitewell::Error;

#[test]
fn error_discriminants_match_contract_spec() {
    assert_eq!(Error::EmptyName as u32, 1);
    assert_eq!(Error::AlreadyInit as u32, 2);
    assert_eq!(Error::NotAdmin as u32, 3);
    assert_eq!(Error::Paused as u32, 4);
    assert_eq!(Error::Blocked as u32, 10);
    assert_eq!(Error::NotBlocked as u32, 11);
    assert_eq!(Error::TooEarly as u32, 12);
    assert_eq!(Error::Expired as u32, 13);
    assert_eq!(Error::UnknownAction as u32, 14);
    assert_eq!(Error::InvalidDelay as u32, 15);
}
