def helper_function(text: str) -> str:
    return f"Processed: {text.upper()}"

def calculate_tax(amount: float) -> float:
    # FIXME: tax rate should be dynamic
    return amount * 0.2
